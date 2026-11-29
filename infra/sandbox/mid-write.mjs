import { setTimeout } from "node:timers/promises";

export async function afterPartialWrite() {
  if (process.env.CONTINUUM_TEST_HOLD_WRITE !== "1") return;
  process.stderr.write("continuum-test-mid-write\n");
  await setTimeout(60_000);
}
