import { describe, expect, it } from "vitest";
import {
  assertWorkerServiceTokenUser, parseWorkerServiceUserSid,
} from "../src/protected-mutation-service/worker-service-identity.js";
const worker = "S-1-5-80-123-234-345-456-567";
const gateway = "S-1-5-80-111-222-333-444-555";
describe("native worker process TokenUser", () => {
  it("parses exactly one native service SID, rejecting multiple/malformed", () => {
    expect(parseWorkerServiceUserSid('"NT SERVICE\\Worker","'+worker+'"\r\n')).toBe(worker);
    for (const bad of ["S-1-5-18", worker + "\n" + gateway,
      "S-1-5-80-111-222", "x".repeat(2049), ""]) {
      expect(parseWorkerServiceUserSid(bad)).toBeUndefined();
    }
  });
  it("never treats an interactive or guessed service identity as approved", () => {
    expect(() => assertWorkerServiceTokenUser("S-1-5-18")).toThrow();
    if (process.platform === "win32") {
      expect(() => assertWorkerServiceTokenUser(worker)).toThrow("identity refused");
    } else {
      expect(() => assertWorkerServiceTokenUser(worker)).toThrow("not approved");
    }
  });
});
