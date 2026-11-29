/** A deliberately limited formula grammar. Never forward arbitrary expressions to Office. */
interface Reference {
  sheet?: string;
  column: number;
  row: number;
}
interface Argument {
  first: Reference;
  last?: Reference;
}
interface Formula {
  aggregate?: "SUM" | "AVERAGE";
  args: Argument[];
}
type Cell = string | number | { formula: string };
interface Sheet {
  name: string;
  cells: Record<string, Cell>;
}
type ErrorCode = "#REF!" | "#DIV/0!" | "#NUM!" | "#VALUE!";
type Result = string | number | { error: ErrorCode };

const numberPattern = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[Ee][+-]?\d+)?$/;
const refPattern =
  /^(?:(?:'((?:[^'[\]:/\\?*]|'')+)'|([A-Za-z_][A-Za-z0-9_.]*))!)?(\$?[A-Za-z]{1,2})\$?([1-9][0-9]{0,3})/;

function reference(input: string): [Reference, string] | null {
  const match = refPattern.exec(input);
  if (!match) return null;
  const column = [...match[3]!.replace("$", "").toUpperCase()].reduce(
    (n, c) => n * 26 + c.charCodeAt(0) - 64,
    0,
  );
  const row = Number(match[4]);
  if (column > 100 || row > 1000) return null;
  return [
    { sheet: match[1]?.replace(/''/g, "'") ?? match[2], column, row },
    input.slice(match[0].length).trim(),
  ];
}

function parseFormula(input: string): Formula | null {
  if (
    input.length > 512 ||
    !input.startsWith("=") ||
    [...input].some((char) => char.charCodeAt(0) < 32)
  )
    return null;
  let rest = input.slice(1).trim();
  const aggregateMatch = /^(SUM|AVERAGE)\s*\(/i.exec(rest);
  const aggregate = aggregateMatch?.[1]?.toUpperCase() as Formula["aggregate"];
  if (aggregateMatch) rest = rest.slice(aggregateMatch[0].length).trim();
  const args: Argument[] = [];
  let referencedCells = 0;
  while (args.length < 32) {
    const next = reference(rest);
    if (!next) return null;
    const [first, remaining] = next;
    rest = remaining;
    let last: Reference | undefined;
    if (aggregate && rest.startsWith(":")) {
      const end = reference(rest.slice(1).trim());
      if (!end || end[0].sheet !== undefined) return null;
      [last, rest] = end;
    }
    referencedCells += last
      ? (Math.abs(first.column - last.column) + 1) * (Math.abs(first.row - last.row) + 1)
      : 1;
    if (referencedCells > 10000) return null;
    args.push({ first, last });
    if (!aggregate) return rest === "" ? { args } : null;
    if (rest === ")") return { aggregate, args };
    if (!rest.startsWith(",")) return null;
    rest = rest.slice(1).trim();
  }
  return null;
}

export function isStudioFormula(input: string): boolean {
  return parseFormula(input) !== null;
}

export function studioExcelFormula(input: string): string {
  if (!isStudioFormula(input)) throw new Error("Unsupported Studio formula");
  return input
    .slice(1)
    .split(/('(?:[^']|'')*')/)
    .map((token, index) => (index % 2 ? token : token.replace(/\s/g, "")))
    .join("");
}

function numberFromInput(input: string): number | undefined {
  const trimmed = input.trim();
  if (!numberPattern.test(trimmed)) return;
  const value = Number(trimmed);
  if (Number.isFinite(value) && (value === 0 || Math.abs(value) >= 2.2250738585072014e-308))
    return value;
}

export function studioCellFromInput(input: string): Cell {
  if (input.startsWith("'")) return input.slice(1);
  if (input.startsWith("=")) return { formula: input };
  return numberFromInput(input) ?? input;
}

export function studioCellInput(value: Cell | undefined): string {
  if (typeof value === "object") return value.formula;
  if (typeof value !== "string") return value === undefined ? "" : String(value);
  return /^[=']/.test(value) || numberFromInput(value) !== undefined ? "'" + value : value;
}

function address(column: number, row: number): string {
  const low = String.fromCharCode(65 + ((column - 1) % 26));
  return (column > 26 ? String.fromCharCode(64 + Math.floor((column - 1) / 26)) : "") + low + row;
}

export function createStudioFormulaEvaluator(sheets: readonly Sheet[]) {
  const byName = new Map(sheets.map((sheet, index) => [sheet.name.toLowerCase(), index]));
  return (sheet: number, cell: string): Result | undefined => {
    const initial = sheets[sheet]?.cells[cell];
    if (typeof initial !== "object") return initial;
    const pending = new Set<string>();
    const computed = new Map<string, Result>();
    let work = 24000;
    const visit = (index: number, key: string): Result | undefined => {
      if (--work < 0 || pending.size >= 64) return { error: "#NUM!" };
      const value = sheets[index]?.cells[key];
      if (typeof value !== "object") return value;
      const id = index + ":" + key;
      if (pending.has(id)) return { error: "#REF!" };
      if (computed.has(id)) return computed.get(id);
      const parsed = parseFormula(value.formula);
      if (!parsed) return { error: "#VALUE!" };
      pending.add(id);
      const result = evaluate(parsed, index);
      pending.delete(id);
      computed.set(id, result);
      return result;
    };
    const evaluate = ({ aggregate, args }: Formula, index: number): Result => {
      let sum = 0;
      let count = 0;
      for (const { first, last = first } of args) {
        const target = first.sheet === undefined ? index : byName.get(first.sheet.toLowerCase());
        if (target === undefined) return { error: "#REF!" };
        for (let row = Math.min(first.row, last.row); row <= Math.max(first.row, last.row); row++) {
          for (
            let col = Math.min(first.column, last.column);
            col <= Math.max(first.column, last.column);
            col++
          ) {
            const result = visit(target, address(col, row));
            if (typeof result === "object") return result;
            if (!aggregate) return result ?? 0;
            if (typeof result === "number") {
              sum += result;
              count++;
            }
          }
        }
      }
      if (aggregate === "AVERAGE" && !count) return { error: "#DIV/0!" };
      const result = aggregate === "AVERAGE" ? sum / count : sum;
      return Number.isFinite(result) ? result : { error: "#NUM!" };
    };
    return visit(sheet, cell);
  };
}
