/**
 * 一个极简计算器，专门给 AgentLoom 做演示。
 *
 * 注意：divide 函数目前没有除零保护——这是故意留给 agent 发现和修复的。
 */

export function add(a, b) {
  return a + b;
}

export function subtract(a, b) {
  return a - b;
}

export function multiply(a, b) {
  return a * b;
}

/**
 * 除法。
 * BUG: 当 b === 0 时返回 Infinity / NaN，而不是抛错。
 */
export function divide(a, b) {
  return a / b;
}
