import { expect, test, vi } from "vitest";
import type { Invoke } from "./host";
import { quitter } from "./quit";

function setup(guard: (exit: () => Promise<void>) => Promise<boolean>) {
  const calls: string[] = [];
  const invoke = vi.fn(async (cmd: string) => void calls.push(cmd)) as unknown as Invoke;
  const closeAndQuit = vi.fn(guard);
  return { quit: quitter(closeAndQuit, invoke), closeAndQuit, calls };
}

test("approved → quit_app only", async () => {
  const { quit, calls } = setup(async (exit) => (await exit(), true));
  await quit();
  expect(calls).toEqual(["quit_app"]);
});

test("cancelled or failed save (guard resolves false) → quit_cancelled", async () => {
  const { quit, calls } = setup(async () => false);
  await quit();
  expect(calls).toEqual(["quit_cancelled"]);
});

test("guard throws → quit_cancelled, error still reported", async () => {
  const { quit, calls } = setup(async () => { throw "dialog failed"; });
  await expect(quit()).rejects.toBe("dialog failed");
  expect(calls).toEqual(["quit_cancelled"]);
});

test("quits requested while one runs join it: one prompt, one reply", async () => {
  let answer!: (ok: boolean) => void;
  const { quit, closeAndQuit, calls } = setup(() => new Promise((r) => (answer = r)));
  const first = quit();
  const second = quit();
  expect(second).toBe(first);
  answer(false);
  await Promise.all([first, second]);
  expect(closeAndQuit).toHaveBeenCalledTimes(1);
  expect(calls).toEqual(["quit_cancelled"]);
  // Finished: the next quit runs the guard again.
  const third = quit();
  expect(third).not.toBe(first);
  answer(false);
  await third;
  expect(closeAndQuit).toHaveBeenCalledTimes(2);
});
