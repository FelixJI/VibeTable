export interface StringExpressionFailure {
  ok: false;
  error: "syntax" | "limit";
  /** One-based position in the expression, measured in UTF-16 code units. */
  position: number;
}

type Result = { ok: true; values: string[] } | StringExpressionFailure;
type Variables<Source> = Readonly<Record<string, (source: Source) => string>>;
type Term<Source> = (source: Source, index: string) => string;
type Transform = (value: string) => string;

const MAX_EXPRESSION = 512;
const MAX_TEXT = 1024;

class ExpressionError extends Error {
  constructor(readonly position: number, readonly reason: "syntax" | "limit" = "syntax") {
    super(reason);
  }
}

// Limit intermediate values as well as final output. Reject unpaired
// surrogates so serialization cannot silently change the output.
function checked(text: string, position: number): string {
  if (text.length > MAX_TEXT) throw new ExpressionError(position, "limit");
  if (/[\uD800-\uDFFF]/u.test(text)) throw new ExpressionError(position);
  return text;
}

// Only string terms, concatenation and explicitly enumerated calls. The
// scanner must consume the entire input. No host or object property lookup.
function parse<Source>(expression: string, variables: Variables<Source>): Term<Source>[] {
  const token = /"(?:[^"\\\u0000-\u001f]|\\.)*"|[a-zA-Z_]\w*|[0-9]+|[+.,()]/uy;
  const whitespace = /\s*/uy;
  let offset = 0;
  function next(): string {
    whitespace.lastIndex = token.lastIndex;
    whitespace.exec(expression);
    offset = whitespace.lastIndex;
    if (offset === expression.length) return "";
    token.lastIndex = offset;
    const match = token.exec(expression);
    if (!match) throw new ExpressionError(offset + 1);
    return match[0];
  }

  function expect(value: string): void {
    if (next() !== value) throw new ExpressionError(offset + 1);
  }

  function literal(raw = next()): string {
    if (!raw.startsWith('"')) throw new ExpressionError(offset + 1);
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      throw new ExpressionError(offset + 1);
    }
    if (typeof value !== "string") throw new ExpressionError(offset + 1);
    return checked(value, offset + 1);
  }

  function readTerm(): Term<Source> {
    const name = next();
    if (name === "index") return (_, index) => index;
    const variable = Object.hasOwn(variables, name) ? variables[name] : undefined;
    if (variable) return variable;
    const text = literal(name);
    return () => text;
  }

  function readMethod(): Transform {
    const method = next();
    const position = offset + 1;
    expect("(");
    let transform: Transform;
    switch (method) {
      case "trim": transform = text => text.trim(); break;
      case "toLowerCase": transform = text => text.toLowerCase(); break;
      case "toUpperCase": transform = text => text.toUpperCase(); break;
      case "padStart": {
        const raw = next();
        if (!/^(?:0|[1-9]\d*)$/.test(raw)) throw new ExpressionError(offset + 1);
        const width = Number(raw);
        if (width > MAX_TEXT) throw new ExpressionError(offset + 1, "limit");
        expect(",");
        const pad = literal();
        transform = text => text.padStart(width, pad);
        break;
      }
      case "replaceAll": {
        const search = literal();
        if (!search) throw new ExpressionError(offset + 1);
        expect(",");
        const replacement = literal();
        // Only literal replacements. JS substitution patterns can expand to
        // the whole prefix/suffix for every match before we check the result.
        if (/\$[$&'\x60]/.test(replacement)) throw new ExpressionError(offset + 1);
        transform = text => {
          const growth = replacement.length - search.length;
          if (growth > 0) {
            let length = text.length;
            for (let i = text.indexOf(search); i !== -1; i = text.indexOf(search, i + search.length)) {
              length += growth;
              if (length > MAX_TEXT) throw new ExpressionError(position, "limit");
            }
          }
          return text.replaceAll(search, replacement);
        };
        break;
      }
      default: throw new ExpressionError(position);
    }
    expect(")");
    return text => checked(transform(text), position);
  }

  const terms: Term<Source>[] = [];
  for (;;) {
    const value = readTerm();
    const position = offset + 1;
    const methods: Transform[] = [];
    let operator = next();
    while (operator === ".") {
      methods.push(readMethod());
      operator = next();
    }
    terms.push((source, index) => {
      let part = checked(value(source, index), position);
      for (const transform of methods) part = transform(part);
      return part;
    });
    if (!operator) return terms;
    if (operator !== "+") throw new ExpressionError(offset + 1);
  }
}

export function evaluateStringExpression<Source>(
  expression: string,
  sources: readonly Source[],
  variables: Variables<Source>,
): Result {
  if (expression.length > MAX_EXPRESSION) return { ok: false, error: "limit", position: MAX_EXPRESSION + 1 };
  try {
    const terms = parse(expression, variables);
    const values = sources.map((source, i) => {
      const index = String(i + 1);
      let value = "";
      for (const term of terms) {
        value += term(source, index);
        if (value.length > MAX_TEXT) throw new ExpressionError(expression.length, "limit");
      }
      return value;
    });
    return { ok: true, values };
  } catch (error) {
    if (!(error instanceof ExpressionError)) throw error;
    return { ok: false, error: error.reason, position: error.position };
  }
}
