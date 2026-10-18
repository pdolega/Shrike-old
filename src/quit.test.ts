import { expect, test, vi } from "vitest";
import type { Invoke } from "./host";
import { quitter } from "./quit";

function setup(guard: (exit: () => Promise<void>) => Promise<boolean>) {
  const calls: [string, unknown][] = [];
  const invoke = vi.fn(async (cmd: string, args?: unknown) => void calls.push([cmd, args])) as unknown as Invoke;
  const closeAndQuit = vi.fn(guard);
  return { quit: quitter(closeAndQuit, invoke), closeAndQuit, calls };
}

test("approved → quit_app only (no request: ⌘Q / close button)", async () => {
  const { quit, calls } = setup(async (exit) => (await exit(), true));
  await quit();
  expect(calls).toEqual([["quit_app", undefined]]);
});

test("approved terminate request → quit_app (Rust answers whatever request waits)", async () => {
  const { quit, calls } = setup(async (exit) => (await exit(), true));
  await quit(7);
  expect(calls).toEqual([["quit_app", undefined]]);
});

test("cancelled or failed save (guard resolves false) → quit_cancelled with the id", async () => {
  const { quit, calls } = setup(async () => false);
  await quit(3);
  await quit();
  expect(calls).toEqual([["quit_cancelled", { request: 3 }], ["quit_cancelled", { request: null }]]);
});

test("guard throws → quit_cancelled, error still reported", async () => {
  const { quit, calls } = setup(async () => { throw "dialog failed"; });
  await expect(quit(2)).rejects.toBe("dialog failed");
  expect(calls).toEqual([["quit_cancelled", { request: 2 }]]);
});

test("quits requested while one runs join it: one prompt, one reply carrying the request id", async () => {
  let answer!: (ok: boolean) => void;
  const { quit, closeAndQuit, calls } = setup(() => new Promise((r) => (answer = r)));
  const first = quit(); // ⌘Q
  const second = quit(5); // Dock quit arrives while the prompt is open
  expect(second).toBe(first);
  answer(false);
  await Promise.all([first, second]);
  expect(closeAndQuit).toHaveBeenCalledTimes(1);
  expect(calls).toEqual([["quit_cancelled", { request: 5 }]]);
  // Finished: the next quit runs the guard again, without the old id.
  const third = quit();
  expect(third).not.toBe(first);
  answer(false);
  await third;
  expect(closeAndQuit).toHaveBeenCalledTimes(2);
  expect(calls[1]).toEqual(["quit_cancelled", { request: null }]);
});

test("request joining an approved run → quit_app only, never quit_cancelled", async () => {
  let approve!: () => void;
  const { quit, calls } = setup(async (exit) => {
    await new Promise<void>((r) => (approve = r));
    await exit();
    return true;
  });
  const first = quit();
  void quit(9);
  approve();
  await first;
  expect(calls).toEqual([["quit_app", undefined]]);
});
