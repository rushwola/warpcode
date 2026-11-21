/**
 * 人体 → 装配清单投影（v2.1-L1）。
 *
 * loader 的整条装载流水线（材质化/信任门/合成插件/素材枚举）消费的是 β4 的
 * AssemblyManifest。人体是它的超集，所以装载人体 = 先把人体投影成 AssemblyManifest，
 * 再走既有流水线——不新增第二条装载轨道（单轨原则），人体特有字段
 * （主脉/元神段/persona）由引擎适配与 persona 脏腑另行消费。
 *
 * 纯函数：只依赖入参，不做 IO，也不做校验（调用方先 validateBody 再投影）。
 */
import type { AssemblyManifest } from "./manifest.js";
import type { BodyManifest } from "./body-manifest.js";
import { expandMeridians } from "./body-validate.js";

export function projectBodyToAssembly(body: BodyManifest): AssemblyManifest {
  const { meridians, templateDefiners } = expandMeridians(body);

  // 模板经络若已由人体挂载的内置插件在代码里定义（如 builtin:base 定义 central），
  // 合成插件必须跳过，否则内核对重名经络直接抛错。没挂载定义者的模板经络仍按声明定义。
  const mountedRefs = new Set(
    body.plugins.filter((entry) => entry.enabled !== false).map((entry) => entry.ref),
  );
  const toDefine = meridians.filter((meridian) => {
    const definer = templateDefiners.get(meridian.name);
    return definer === undefined || !mountedRefs.has(definer);
  });

  // loop 标记是人体层语义，合成插件只需要 name+slots，投影时剥掉。
  return {
    plugins: body.plugins,
    meridians: toDefine.map(({ name, slots }) => ({ name, slots: [...slots] })),
    bindings: body.bindings,
  };
}
