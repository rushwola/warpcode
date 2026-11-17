/**
 * CSS Module 的类型面：Vite 构建期把 .module.css 编成类名映射对象，
 * tsc 不理解这套导入，这里给最小声明让类型工程通过。
 * 键的具体字面量不做穷举（styles.xxx 动态取值场景），统一为 string 索引。
 */
declare module "*.module.css" {
  const classes: Record<string, string>;
  export default classes;
}
