/**
 * v2.1-L1 内置人体模板：与 v2.0 默认装配同源、自身通过校验、投影无重名定义。
 */
import { describe, expect, it } from "vitest";
import { DEFAULT_ASSEMBLY_REFS } from "../../../src/v2/plugins/loader/index.js";
import {
  BODY_TEMPLATES,
  BUILTIN_BODY_PLUGIN_REFS,
  instantiateBodyTemplate,
} from "../../../src/v2/plugins/loader/body-templates.js";
import { validateBody } from "../../../src/v2/plugins/loader/body-validate.js";
import { projectBodyToAssembly } from "../../../src/v2/plugins/loader/body-project.js";

const identity = { name: "demo", version: "1.0.0" };

describe("v2.1-L1 内置人体模板", () => {
  it("builtin-body 的七件套与 loader 的 DEFAULT_ASSEMBLY_REFS 严格同序同源（防两处漂移）", () => {
    expect([...BUILTIN_BODY_PLUGIN_REFS]).toEqual([...DEFAULT_ASSEMBLY_REFS]);
  });

  it("两个模板实例化后都通过 validateBody", () => {
    for (const info of BODY_TEMPLATES) {
      const body = instantiateBodyTemplate(info.id, identity);
      expect(validateBody(body), `模板 ${info.id}`).toEqual([]);
    }
  });

  it("builtin-body 投影跳过 central/tool：它们由 builtin:base/tool-meridian 代码定义，避免内核重名报错", () => {
    const projected = projectBodyToAssembly(instantiateBodyTemplate("builtin-body", identity));
    expect(projected.meridians).toEqual([]);
    expect(projected.plugins.map((p) => p.ref)).toEqual([...DEFAULT_ASSEMBLY_REFS]);
  });

  it("empty-body 只带运行时地板，主脉由合成插件按声明定义", () => {
    const body = instantiateBodyTemplate("empty-body", identity);
    expect(body.plugins.map((p) => p.ref)).toEqual(["builtin:core-zang", "builtin:turn-runner"]);
    expect(projectBodyToAssembly(body).meridians).toEqual([{ name: "main", slots: ["think"] }]);
  });

  it("没挂定义者时模板经络照常由合成插件定义（规则自动成立，无需用户声明）", () => {
    const body = instantiateBodyTemplate("builtin-body", identity);
    // 去掉 builtin:base，standard-react 的 central 就必须由声明定义。
    body.plugins = body.plugins.filter((p) => p.ref !== "builtin:base");
    const names = projectBodyToAssembly(body).meridians.map((m) => m.name);
    expect(names).toContain("central");
    expect(names).not.toContain("tool"); // tool 的定义者 builtin:tool-meridian 仍挂载
  });

  it("模板实例互相独立：改一个不污染另一个或模板定义", () => {
    const a = instantiateBodyTemplate("empty-body", identity);
    const b = instantiateBodyTemplate("empty-body", identity);
    a.meridians[0].slots.push("hacked");
    expect(b.meridians[0].slots).toEqual(["think"]);
  });
});
