import { test } from "node:test";
import assert from "node:assert/strict";
import { add, subtract, multiply, divide } from "../src/calculator.js";

test("add adds two numbers", () => {
  assert.equal(add(2, 3), 5);
});

test("subtract subtracts b from a", () => {
  assert.equal(subtract(5, 3), 2);
});

test("multiply multiplies two numbers", () => {
  assert.equal(multiply(4, 3), 12);
});

test("divide divides a by b", () => {
  assert.equal(divide(10, 2), 5);
});

// 故意缺少：divide 除零的测试——任务之一就是让 agent 加上它。
