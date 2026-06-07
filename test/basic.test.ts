import { describe, expect, it } from "vitest";

import { getProductDescription, productName } from "../src/utils/product.js";

describe("product metadata", () => {
  it("exposes the product name", () => {
    expect(productName).toBe("LoopForge");
  });

  it("describes the project", () => {
    expect(getProductDescription()).toContain("coding agent harness");
  });
});
