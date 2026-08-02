# hello-agentloom

这是一个用于试用 AgentLoom 的最小示例项目：一个 4 函数计算器，`divide` 故意留了除零 bug。

## 快速试玩

在 agent-loom 根目录运行：

```bash
npm run dev -- --cwd examples/hello-agentloom
```

然后按顺序给 AgentLoom 以下三个任务：

### 任务 1：阅读代码

```
请阅读 src/calculator.ts，用一句话总结每个函数的作用，并指出你发现的任何问题。
```

### 任务 2：修复 bug + 加测试

```
divide 函数在除零时返回 Infinity，这不对。请修复它（除零时抛错），并在 test/calculator.test.ts 里加一个除零测试。改完运行 npm test 验证。
```

### 任务 3：增加功能

```
给 calculator 加一个取模函数 modulo(a, b)，并补充测试。b 为零时也要抛错。
```

## 不用 agent，直接跑测试

```bash
npm test
```
