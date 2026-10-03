import { describe, expect, test } from "bun:test";
import { runSingleFlight } from "../launcher/src/auth-confirmation";

describe("manual-auth confirmation single-flight", () => {
  test("a burst of button clicks sends exactly one request", async () => {
    const lock = { current: false };
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let requests = 0;
    const request = () => runSingleFlight(lock, async () => {
      requests += 1;
      await gate;
      return "ready";
    });

    const first = request();
    const duplicates = [request(), request(), request()];
    expect(requests).toBe(1);
    expect(await Promise.all(duplicates)).toEqual([undefined, undefined, undefined]);
    release();
    expect(await first).toBe("ready");
    expect(lock.current).toBe(false);
  });

  test("an accurate request error unlocks a deliberate manual retry", async () => {
    const lock = { current: false };
    await expect(runSingleFlight(lock, async () => {
      throw new Error("bounded readiness failed");
    })).rejects.toThrow("bounded readiness failed");
    expect(lock.current).toBe(false);
    expect(await runSingleFlight(lock, async () => "retry accepted")).toBe("retry accepted");
  });
});
