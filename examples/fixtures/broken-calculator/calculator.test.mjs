import { strictEqual } from "node:assert";
import { test } from "node:test";
import { add } from "./calculator.mjs";

test("adds positive and negative numbers", () => {
  strictEqual(add(7, 4), 11);
  strictEqual(add(-4, 2), -2);
});
