import { evaluateStringExpression, type StringExpressionFailure } from "../../stringExpression";

interface Source {
  readonly stem: string;
  readonly folder: string;
}

type Result = { ok: true; names: string[] } | StringExpressionFailure;

const variables = {
  stem: (source: Source) => source.stem,
  folder: (source: Source) => source.folder,
};

export function evaluateNames(expression: string, sources: readonly Source[]): Result {
  const result = evaluateStringExpression(expression, sources, variables);
  return result.ok ? { ok: true, names: result.values } : result;
}
