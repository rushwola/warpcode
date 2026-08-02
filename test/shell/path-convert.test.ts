import { describe, it, expect } from "vitest";
import {
  isWindowsAbsolutePath,
  toGitBashPath,
  toWslPath,
  fromGitBashPath,
  fromWslPath,
} from "../../src/shell/path-convert.js";

describe("shell path conversion", () => {
  describe("isWindowsAbsolutePath", () => {
    it("recognizes drive-letter paths with backslashes", () => {
      expect(isWindowsAbsolutePath("C:\\Users\\foo")).toBe(true);
    });
    it("recognizes drive-letter paths with forward slashes", () => {
      expect(isWindowsAbsolutePath("C:/Users/foo")).toBe(true);
      expect(isWindowsAbsolutePath("d:/projects/x")).toBe(true);
    });
    it("rejects relative and POSIX paths", () => {
      expect(isWindowsAbsolutePath("src/foo.ts")).toBe(false);
      expect(isWindowsAbsolutePath("/usr/local/bin")).toBe(false);
      expect(isWindowsAbsolutePath("..\\foo")).toBe(false);
    });
  });

  describe("toGitBashPath", () => {
    it("converts Windows path to /c/... form", () => {
      expect(toGitBashPath("C:\\Users\\foo\\bar")).toBe("/c/Users/foo/bar");
    });
    it("accepts forward slashes too", () => {
      expect(toGitBashPath("D:/projects/agent-loom")).toBe("/d/projects/agent-loom");
    });
    it("handles drive root", () => {
      expect(toGitBashPath("C:\\")).toBe("/c");
    });
    it("leaves POSIX paths and relative paths untouched", () => {
      expect(toGitBashPath("/usr/local/bin/bash")).toBe("/usr/local/bin/bash");
      expect(toGitBashPath("src/foo.ts")).toBe("src/foo.ts");
    });
    it("is idempotent on already-converted paths", () => {
      expect(toGitBashPath("/c/Users/foo")).toBe("/c/Users/foo");
    });
  });

  describe("toWslPath", () => {
    it("converts Windows path to /mnt/c/... form", () => {
      expect(toWslPath("C:\\Users\\foo\\bar")).toBe("/mnt/c/Users/foo/bar");
    });
    it("accepts forward slashes", () => {
      expect(toWslPath("D:/projects")).toBe("/mnt/d/projects");
    });
    it("handles drive root", () => {
      expect(toWslPath("E:\\")).toBe("/mnt/e");
    });
    it("leaves non-Windows paths untouched", () => {
      expect(toWslPath("/home/user/x")).toBe("/home/user/x");
      expect(toWslPath("../relative")).toBe("../relative");
    });
  });

  describe("fromGitBashPath", () => {
    it("converts /c/... back to Windows path", () => {
      expect(fromGitBashPath("/c/Users/foo/bar")).toBe("C:\\Users\\foo\\bar");
    });
    it("handles drive root", () => {
      expect(fromGitBashPath("/c")).toBe("C:\\");
    });
    it("leaves non-drive paths untouched", () => {
      expect(fromGitBashPath("/usr/local/bin")).toBe("/usr/local/bin");
      expect(fromGitBashPath("relative/path")).toBe("relative/path");
    });
    it("round-trips with toGitBashPath", () => {
      const original = "C:\\Program Files\\Git\\bin";
      expect(fromGitBashPath(toGitBashPath(original))).toBe(original);
    });
  });

  describe("fromWslPath", () => {
    it("converts /mnt/c/... back to Windows path", () => {
      expect(fromWslPath("/mnt/c/Users/foo")).toBe("C:\\Users\\foo");
    });
    it("handles drive root", () => {
      expect(fromWslPath("/mnt/d")).toBe("D:\\");
    });
    it("leaves other paths untouched", () => {
      expect(fromWslPath("/home/user/x")).toBe("/home/user/x");
    });
    it("round-trips with toWslPath", () => {
      const original = "D:\\WSL\\projects\\x";
      expect(fromWslPath(toWslPath(original))).toBe(original);
    });
  });
});
