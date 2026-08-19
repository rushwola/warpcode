// 学习用样例文件。把 hover 位置放在下面 "greet" 的 'g' 上：
//   --line 5 --character 10
// （LSP 是 0-based 行列，脚本会自动把 1-based 输入转成 0-based）

function greet(name: string): string {
  return `Hello, ${name}!`
}

const message: string = greet("Warpcode")
console.log(message)
