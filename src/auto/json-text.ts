// Changes single entries in the text of a JSON file. JSON.parse and JSON.stringify would write the whole
// file again: lists on one line become several lines, long numbers lose digits, and a key that is there
// twice is kept once. Here every other character stays as it is, and removing an entry that was added
// gives back the text from before. The text must be valid JSON already.

// Where a value starts and ends in the text, with the entries of an object or a list. An entry starts at
// its key.
type Value = { start: number; end: number; entries: Array<{ key?: string; start: number; value: Value }> };

// A string, or a number, true, false or null.
const SIMPLE_VALUE = /"(?:[^"\\]|\\.)*"|[^\s,:\]}]+/y;

function read(text: string, from: number): Value {
  // \s also takes the byte order mark that some Windows editors put first.
  const skipSpace = (position: number) => position + text.slice(position).search(/\S/);
  const start = skipSpace(from);
  const isObject = text[start] === "{";
  if (!isObject && text[start] !== "[") {
    SIMPLE_VALUE.lastIndex = start;
    return { start, end: start + SIMPLE_VALUE.exec(text)![0].length, entries: [] };
  }
  const entries: Value["entries"] = [];
  let position = skipSpace(start + 1);
  while (!"]}".includes(text[position])) {
    const key = isObject ? read(text, position) : undefined;
    const value = read(text, key ? skipSpace(key.end) + 1 : position);
    entries.push({ key: key && JSON.parse(text.slice(key.start, key.end)), start: position, value });
    position = skipSpace(value.end);
    if (text[position] === ",") position = skipSpace(position + 1);
  }
  return { start, end: position + 1, entries };
}

type Step = string | number;

// Of a key that is there twice, the last one counts, as in JSON.parse.
const indexOf = ({ entries }: Value, step: Step) =>
  typeof step === "number" ? step : entries.findLastIndex(({ key }) => key === step);

// Adds an entry at the end of the object or list at a path. It is written like the entry before it: on
// the same line, or on new lines with the indent of the file.
export function addEntry(text: string, path: Step[], key: string | undefined, value: unknown): string {
  const { start, entries } = path.reduce((parent, step) => parent.entries[indexOf(parent, step)].value, read(text, 0));
  const lineEnd = text.includes("\r\n") ? "\r\n" : "\n";
  const indent = text.match(/\n([ \t]+)"/)?.[1] ?? "  ";
  // space is the white space before the new entry.
  const write = (space: string) => {
    const isOnNewLine = space.includes("\n");
    const name = key === undefined ? "" : `${JSON.stringify(key)}:${isOnNewLine ? " " : ""}`;
    const json = JSON.stringify(value, null, isOnNewLine ? indent : undefined);
    return space + name + json.replaceAll("\n", lineEnd + space.slice(space.lastIndexOf("\n") + 1));
  };
  const last = entries.at(-1);
  if (last) {
    const space = text.slice(entries.at(-2)?.value.end ?? start + 1, last.start).match(/\s*$/)![0];
    return `${text.slice(0, last.value.end)},${write(space)}${text.slice(last.value.end)}`;
  }
  // An object or list that was empty before gets the entry between two blanks, see removeEntry.
  const [space, after] = path.length ? [" ", " "] : [lineEnd + indent, lineEnd];
  return text.slice(0, start + 1) + write(space) + after + text.slice(start + 1);
}

// Removes the entry at a path. When it was the only one in its object or list, that one goes too,
// unless the blanks from addEntry show that it was there before.
export function removeEntry(text: string, path: Step[]): string {
  const parents = [read(text, 0)];
  for (const step of path.slice(0, -1)) parents.push(parents.at(-1)!.entries[indexOf(parents.at(-1)!, step)].value);
  const wasEmpty = ({ start, entries: [only] }: Value) => only.start === start + 2 && text[start + 1] === " " && text[only.value.end] === " ";
  let depth = path.length - 1;
  while (depth > 0 && parents[depth].entries.length === 1 && !wasEmpty(parents[depth])) depth -= 1;

  const { start, entries } = parents[depth];
  const index = indexOf(parents[depth], path[depth]);
  const entry = entries[index];
  if (index > 0) return text.slice(0, entries[index - 1].value.end) + text.slice(entry.value.end);
  if (entries.length > 1) return text.slice(0, entry.start) + text.slice(entries[1].start);
  return text.slice(0, start + 1) + text.slice(entry.value.end).replace(/^(\r?\n| )/, "");
}
