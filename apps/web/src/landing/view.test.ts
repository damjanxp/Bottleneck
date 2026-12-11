import { describe, expect, it } from "vitest";
import { decideView } from "./view.ts";

describe("decideView (landing or app)", () => {
  it("shows the landing page to a first-time visitor on the home page", () => {
    expect(decideView("/", "", false)).toBe("landing");
    expect(decideView("/index.html", "", false)).toBe("landing");
  });
  it("opens the app once the landing page was seen", () => {
    expect(decideView("/", "", true)).toBe("app");
  });
  it("follows #intro and #app", () => {
    expect(decideView("/", "#intro", true)).toBe("landing");
    expect(decideView("/", "#app", false)).toBe("app");
  });
  it("never shows the landing page on a shared-venue link or another path", () => {
    expect(decideView("/v/abc123", "", false)).toBe("app");
    expect(decideView("/v/abc123", "#intro", false)).toBe("app");
    expect(decideView("/somewhere", "", false)).toBe("app");
  });
  it("treats an unknown fragment as the app", () => {
    expect(decideView("/", "#other", false)).toBe("app");
  });
});
