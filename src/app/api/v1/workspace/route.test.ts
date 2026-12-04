import { describe, expect, it } from "vitest";
import * as route from "./route";

describe("workspace route", () => {
  it("exposes no write path to the trusted company profile", () => {
    // Next answers 405 for a method the route module does not export.
    expect(Object.keys(route).sort()).toEqual(["GET", "POST"]);
    expect("PATCH" in route).toBe(false);
    expect("PUT" in route).toBe(false);
  });
});
