import { describe, expect, test } from "bun:test";
import {
  AppServerShadowHandshake,
  PINNED_APP_SERVER_PROTOCOL,
  assertPinnedAppServerProtocol,
} from "../src/workbench/app-server-shadow";

const pinnedIdentity = {
  codexVersion: "0.146.1",
  combinedSchemaRawSha256: "076851E5AF9B4A7B1940A73BE3E703BEEBF6D390BB5DC0049C8243B47B3DCDBE",
  combinedSchemaCanonicalSha256: "C0247D23BAF8CF9ABCD7C1150638537C68B7D2C75DDD80158E514D9B4FF26460",
  v2SchemaRawSha256: "1087B32757030C1B117BAF179EB9E01AB6335A110EBF80248DD02FE170F6DEB1",
  v2SchemaCanonicalSha256: "0DBB75599E372F1D46ACB5FB31703909ACD5794DE39F6C027A70DEA3DC38D366",
} as const;

describe("App Server read-only shadow handshake", () => {
  test("accepts only the exact Codex 0.146.1 protocol identity", () => {
    expect(PINNED_APP_SERVER_PROTOCOL).toEqual(pinnedIdentity);
    expect(assertPinnedAppServerProtocol(pinnedIdentity)).toEqual(pinnedIdentity);
    expect(() => assertPinnedAppServerProtocol({
      ...pinnedIdentity,
      v2SchemaCanonicalSha256: "0".repeat(64),
    })).toThrow("App Server protocol fingerprint mismatch");
  });

  test("emits initialize once and initialized only after a matching valid response", () => {
    const handshake = new AppServerShadowHandshake(pinnedIdentity);
    expect(handshake.state).toBe("READY_TO_INITIALIZE");
    expect(handshake.initialize(41)).toEqual({
      id: 41,
      method: "initialize",
      params: {
        clientInfo: { name: "zhiluopan-read-only-shadow", title: "智罗盘AI Read-only Shadow", version: "0.1.0" },
        capabilities: { experimentalApi: false },
      },
    });
    expect(handshake.state).toBe("AWAITING_INITIALIZE_RESPONSE");
    expect(() => handshake.initialize(42)).toThrow("initialize already sent");

    expect(handshake.acceptInitializeResponse({
      id: 41,
      result: {
        codexHome: "C:\\Users\\PC\\.codex",
        platformFamily: "windows",
        platformOs: "windows",
        userAgent: "codex_cli_rs/0.146.1",
      },
    })).toEqual({ method: "initialized" });
    expect(handshake.state).toBe("INITIALIZED_READ_ONLY");
    expect(handshake.shadowOnly).toBe(true);
    expect(handshake.sideEffectsAllowed).toBe(false);
  });

  test("fails closed on out-of-order, mismatched, malformed, or wrong-version responses", () => {
    const beforeInitialize = new AppServerShadowHandshake(pinnedIdentity);
    expect(() => beforeInitialize.acceptInitializeResponse({ id: 1, result: {} }))
      .toThrow("initialize response arrived out of order");
    expect(beforeInitialize.state).toBe("FAILED_CLOSED");

    const wrongId = new AppServerShadowHandshake(pinnedIdentity);
    wrongId.initialize(7);
    expect(() => wrongId.acceptInitializeResponse({
      id: 8,
      result: { codexHome: "C:\\Codex", platformFamily: "windows", platformOs: "windows", userAgent: "codex_cli_rs/0.146.1" },
    })).toThrow("initialize response id mismatch");
    expect(wrongId.state).toBe("FAILED_CLOSED");

    const wrongVersion = new AppServerShadowHandshake(pinnedIdentity);
    wrongVersion.initialize(9);
    expect(() => wrongVersion.acceptInitializeResponse({
      id: 9,
      result: { codexHome: "C:\\Codex", platformFamily: "windows", platformOs: "windows", userAgent: "codex_cli_rs/0.147.0" },
    })).toThrow("App Server version mismatch");
    expect(wrongVersion.state).toBe("FAILED_CLOSED");
  });
});
