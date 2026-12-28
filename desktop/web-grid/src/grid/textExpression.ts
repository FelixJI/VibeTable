import { evaluateStringExpression } from "../stringExpression";

const variables = {
  value: (value: string) => value,
};

export function evaluateText(expression: string, values: readonly string[]) {
  return evaluateStringExpression(expression, values, variables);
}
