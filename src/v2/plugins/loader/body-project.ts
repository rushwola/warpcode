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
  // 模板经络并入；loop 标记是人体层语义，合成插件只需要 name+slots，投影时剥掉。
  const { meridians } = expandMeridians(body);
  return {
    plugins: body.plugins,
    meridians: meridians.map(({ name, slots }) => ({ name, slots: [...slots] })),
    bindings: body.bindings,
  };
}
