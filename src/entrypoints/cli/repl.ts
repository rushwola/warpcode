/**
 * CLI 交互层：runtime 事件的纯 IO 适配器。
 *
 * v0.11.5 重构后，本文件不再包含任何 agent 驱动逻辑（消息管理、runAgent 编排、
 * 权限流程都由 AgentRuntime 承担）。CLI 只做三件事：
 *
 * 1. 订阅 runtime 事件，把它们渲染成终端输出
 * 2. 从 stdin 读用户输入，转成 runtime.sendUserMessage() 调用
 * 3. permissionRequested 事件用 readline 问 y/N，通过应答句柄回传结果
 *
 * 未来加 Web/TUI 入口时，只需要新建 `src/web/` 或 `src/tui/`，
 * 用同样的模式订阅 runtime 事件——不需要碰任何内核代码。
 */

import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { readFile, stat } from "node:fs/promises";
import { join, relative } from "node:path";

import type {
  LlmMessage,
  PermissionPrompt,
  PermissionMode,
  TodoItem,
  LoadedProjectInstructions,
  LoadedMemory,
} from "../../runtime/types.js";
import type { AgentRuntime } from "../../runtime/index.js";
import { WarpcodeError } from "../../utils/errors.js";
import { HELP_TEXT } from "../shared/help-text.js";

// ─── 纯展示辅助函数 ──────────────────────────────────────────────

/**
 * 格式化 todo 列表为终端展示文本（复选框语义）。
 */
function formatTodoList(todos: TodoItem[]): string {
  return todos
    .map((item) => {
      switch (item.status) {
        case "completed":
          return "- [x] " + item.content;
        case "in_progress":
          return "- [working] " + item.content;
        case "pending":
          return "- [ ] " + item.content;
      }
    })
    .join("\n");
}

/**
 * 渲染 todo 更新事件到终端。
 */
function renderTodoUpdate(todos: TodoItem[]): void {
  if (todos.length === 0) {
    process.stdout.write("\n[todo] All tasks completed! Todo list cleared.\n\n");
    return;
  }

  const completed = todos.filter((t) => t.status === "completed").length;
  const inProgress = todos.filter((t) => t.status === "in_progress").length;
  const pending = todos.filter((t) => t.status === "pending").length;

  process.stdout.write(
    "\n[todo] Updated " + todos.length + " items (" + completed + " completed, " +
      inProgress + " in progress, " + pending + " pending)\n",
  );
  process.stdout.write("Todo:\n" + formatTodoList(todos) + "\n\n");
}

/**
 * 展示项目指令加载 banner。
 */
function renderInstructionsBanner(
  instructions: LoadedProjectInstructions | null,
  enabled: boolean,
): void {
  // v0.21：feature flag 来自 runtime.config.features.projectInstructions，不再直读 process.env。
  if (!enabled) return;

  if (instructions && instructions.instructions.length > 0) {
    console.log("\n📋 Loaded project instructions:");
    for (const inst of instructions.instructions) {
      const truncateMark = inst.truncated ? " ⚠️ truncated (exceeds 40KB)" : "";
      console.log(`    ${inst.path} (${inst.scope})${truncateMark}`);
    }

    // 显示疑似冲突警告
    if (instructions.conflicts.length > 0) {
      console.log("");
      console.log("⚠️  Possible conflicting instructions:");
      for (const conflict of instructions.conflicts) {
        const desc = conflict.occurrences
          .map((o) => `${o.scope} 提到 "${o.match}"`)
          .join("，");
        const lastOne = conflict.occurrences[conflict.occurrences.length - 1];
        console.log(`   - ${conflict.label}: ${desc}（以 ${lastOne.scope} 为准）`);
      }
    }

    console.log("");
  } else {
    console.log(
      "\n📋 No project instructions found (AGENTS.md / CLAUDE.md / .cursorrules).",
    );
    console.log(
      "   Tip: create AGENTS.md in your project root to tell Warpcode about project conventions.",
    );
    console.log("");
  }
}

/** v0.12：展示启动时加载的项目本地经验记忆。 */
function renderMemoryBanner(memory: LoadedMemory | null, enabled: boolean): void {
  // v0.21：feature flag 来自 runtime.config.features.memory，不再直读 process.env。
  if (!enabled || !memory) return;

  const sizeKB = (memory.totalBytes / 1000).toFixed(1);
  console.log(
    `📋 Loaded memory: ${memory.entries.length} files (${sizeKB} KB) from .warpcode/memory/`,
  );
  if (memory.wasTruncated) {
    console.log(
      `   ⚠️  ${memory.droppedCount} older memory files were not loaded (32KB limit).`,
    );
  }
  console.log("");
}

/**
 * v0.12：首次确认 write_memory 前提示用户把本地记忆目录加入 .gitignore。
 *
 * 只做提示，不自动修改 .gitignore；是否修改由用户自己决定，避免在权限确认外
 * 产生第二个隐式写入副作用。
 */
async function warnIfMemoryIsNotIgnored(workspaceRoot: string): Promise<void> {
  try {
    await stat(join(workspaceRoot, ".git"));
  } catch {
    return; // 非 git 仓库无需提示
  }

  try {
    const content = await readFile(join(workspaceRoot, ".gitignore"), "utf8");
    const ignored = content
      .split("\n")
      .map((line) => line.trim())
      .some(
        (line) =>
          line === ".warpcode" ||
          line === ".warpcode/" ||
          line === ".warpcode/memory" ||
          line === ".warpcode/memory/",
      );
    if (ignored) return;
  } catch {
    // .gitignore 不存在，继续显示提示
  }

  console.log(
    "\n⚠️  .warpcode/memory/ is not ignored by git. " +
      "Memory may contain personal preferences or sensitive context.\n" +
      "   Consider adding `.warpcode/` to the project .gitignore.\n",
  );
}

/**
 * Resume 场景下展示最近历史消息，让用户有上下文感。
 */
function renderResumeContext(initialMessages: LlmMessage[], restoredTodos: TodoItem[]): void {
  console.log(`已恢复 ${initialMessages.length} 条历史消息`);

  const recentMessages = initialMessages.slice(-3);
  if (recentMessages.length > 0) {
    console.log("");
    console.log("─── 最近对话 ───");
    for (const msg of recentMessages) {
      const roleLabel = msg.role === "user" ? "👤 用户" : "🤖 助手";
      const textContent = msg.content
        .filter((c) => c.type === "text")
        .map((c) => c.text)
        .join(" ");
      const truncated = textContent.length > 100 ? textContent.slice(0, 100) + "..." : textContent;
      console.log(`${roleLabel}: ${truncated}`);
    }
    console.log("────────────────");
  }

  if (restoredTodos.length > 0) {
    console.log("");
    console.log("─── 恢复的 Todo ───");
    console.log(formatTodoList(restoredTodos));
    console.log("───────────────────");
  }

  console.log("");
}

/**
 * 交互式询问用户是否批准权限请求。
 * 空回车默认拒绝（secure default）。
 */
async function askPermission(
  rl: ReturnType<typeof createInterface>,
  request: PermissionPrompt,
): Promise<boolean> {
  if (request.kind === "hook_trust") {
    console.log("\n[hook trust]");
    console.log(request.message);
    const answer = (await rl.question("Enable project Hooks for this Runtime? [y/N] "))
      .trim()
      .toLowerCase();
    return answer === "y" || answer === "yes";
  }

  console.log(`\n[permission] ${request.toolName}`);
  console.log(request.message);

  if (request.diff) console.log(request.diff);
  if (request.command) console.log(`Command: ${request.command}`);
  if (request.riskLevel) console.log(`Risk level: ${request.riskLevel}`);
  if (request.query) console.log(`Query: ${request.query}`);
  if (request.url) console.log(`URL: ${request.url}`);

  // v0.16.1：exit_plan_mode 提交计划时，打印计划全文和结构化 Todo 步骤。
  if (request.toolName === "exit_plan_mode") {
    if (request.plan) {
      console.log("\nPlan:");
      console.log(request.plan);
    }
    if (request.todos && request.todos.length > 0) {
      console.log("\nTasks:");
      for (const t of request.todos) {
        const marker = t.status === "in_progress" ? "●" : t.status === "completed" ? "✓" : "○";
        console.log(`  ${marker} ${t.content}`);
      }
    }
    const answer = (await rl.question("\nApprove plan and execute? [y/N] "))
      .trim()
      .toLowerCase();
    return answer === "y" || answer === "yes";
  }

  const target = request.path ? ` for ${request.path}` : "";
  const answer = (await rl.question(`Approve ${request.toolName}${target}? [y/N] `))
    .trim()
    .toLowerCase();
  return answer === "y" || answer === "yes";
}

// ─── CLI 主入口 ─────────────────────────────────────────────────

/**
 * 运行 CLI 交互循环，把 runtime 事件适配到终端 IO。
 *
 * 本函数不持有任何 agent 状态，所有业务逻辑委托给 runtime。
 * CLI 层只做订阅事件 + 渲染 + 收集输入 + 应答权限。
 *
 * @param runtime - 已创建的 AgentRuntime 实例（由 createRuntime() 生成）
 */
export async function runCliRuntime(runtime: AgentRuntime): Promise<void> {
  const rl = createInterface({ input, output });
  let memoryGitignoreChecked = false;
  // v0.16.1：跟踪当前权限模式，用于 readline prompt 前缀和进入 plan 的提示。
  let currentMode = runtime.getPermissionMode();

  // ─── 订阅 runtime 事件，把它们渲染到终端 ─────────────────
  runtime.events.on("textDelta", (text) => {
    process.stdout.write(text);
  });

  runtime.events.on("toolCall", (toolCall) => {
    process.stdout.write(`\n[tool_call] ${toolCall.name} ${JSON.stringify(toolCall.input)}\n`);
  });

  runtime.events.on("toolResult", (toolResult) => {
    const status = toolResult.isError ? "failed" : "succeeded";
    process.stdout.write(`[tool_result] ${toolResult.toolCallId} ${status}\n`);

    // 把工具结果文本打到终端，方便用户观察 agent 在做什么。
    // 截断超长输出（超过 2000 字符）避免刷屏，完整结果始终在模型上下文里。
    if (typeof toolResult.content === "string" && toolResult.content.length > 0) {
      const maxDisplay = 2000;
      let display = toolResult.content;
      let truncated = false;
      if (display.length > maxDisplay) {
        display = display.slice(0, maxDisplay);
        truncated = true;
      }
      const indented = display
        .split("\n")
        .map((line) => `  ${line}`)
        .join("\n");
      process.stdout.write(`${indented}\n`);
      if (truncated) {
        process.stdout.write(`  ... [output truncated, ${toolResult.content.length - maxDisplay} more chars]\n`);
      }
    }

    process.stdout.write("\n");
  });

  runtime.events.on("contextTrimmed", (result) => {
    process.stdout.write(
      `\n[context] 已裁剪 ${result.messagesTrimmed} 条早期消息 ` +
        `(${result.tokenCountBeforeTrim} → ${result.tokenCount} tokens)\n`,
    );
  });

  runtime.events.on("todoUpdated", (items) => {
    renderTodoUpdate(items);
  });

  runtime.events.on("memoryWritten", (entry) => {
    const displayPath = relative(runtime.getWorkspaceRoot(), entry.path) || entry.path;
    console.log(`\n✅ Memory saved: ${displayPath} (${entry.type})\n`);
  });

  runtime.events.on("skillLoaded", (name) => {
    console.log(`\n✅ Loaded skill: ${name}\n`);
  });

  runtime.events.on("skillUnloaded", () => {
    console.log("\n✅ Skill unloaded\n");
  });

  runtime.events.on("hookExecuted", (result) => {
    const shouldShow = process.env.WARPCODE_DEBUG === "1" || result.rejected || result.error;
    if (!shouldShow) return;

    const status = result.rejected ? "rejected" : result.error ? "failed" : "ok";
    console.log(
      `[hooks] ${result.event}: ${result.hookName} ${status} (${result.durationMs}ms)` +
        (result.error ? ` — ${result.error}` : ""),
    );
  });

  runtime.events.on("permissionRequested", (request, response) => {
    // permissionRequested 处理程序不能是 async（EventEmitter 不 await listener），
    // 用立即执行的 async IIFE 完成读取和应答
    void (async () => {
      if (request.toolName === "write_memory" && !memoryGitignoreChecked) {
        memoryGitignoreChecked = true;
        await warnIfMemoryIsNotIgnored(runtime.getWorkspaceRoot());
      }

      const approved = await askPermission(rl, request);
      if (approved) {
        response.approve();
      } else {
        response.deny();
      }
    })();
  });

  runtime.events.on("error", (error: unknown) => {
    console.log("Agent stopped because the model provider returned an error.");
    if (error instanceof Error) {
      console.log(error.message);
      // WarpcodeError 携带 hint 时，用暗色追加一行"怎么办"。
      if (error instanceof WarpcodeError && error.hint) {
        console.log(`\x1b[2m  hint: ${error.hint}\x1b[0m`);
      }
    } else {
      console.log(String(error));
    }
  });

  runtime.events.on("turnComplete", (result) => {
    if (result.stopReason === "max_turns") {
      console.log(`Agent stopped after reaching max turns (${result.turnCount}).`);
    }
    // 每轮结束后补一个空行
    process.stdout.write("\n");
  });

  // v0.16.1：权限模式切换（/plan、enter/exit_plan_mode 工具）。
  // 进入 plan 给出明确提示；从 plan 退出（无论计划批准还是 /normal）也提示一次。
  let wasPlan = currentMode === "plan";
  runtime.events.on("modeChanged", (mode) => {
    const enteringPlan = mode === "plan";
    if (enteringPlan && !wasPlan) {
      console.log("[Plan Mode] Read-only exploration enabled. Use /normal to cancel.");
    } else if (!enteringPlan && wasPlan) {
      console.log("[Plan Mode] Exited. Changes are now allowed.");
    }
    wasPlan = enteringPlan;
    currentMode = mode;
  });

  // ─── 启动 banner ────────────────────────────────────────
  // Resume 场景下，展示恢复的历史消息和 todo
  const initialMessages = runtime.getMessages();
  if (initialMessages.length > 0) {
    renderResumeContext(initialMessages, runtime.getTodos());
  }

  renderInstructionsBanner(
    runtime.getProjectInstructions(),
    runtime.config.features.projectInstructions,
  );
  renderMemoryBanner(runtime.getMemory(), runtime.config.features.memory);

  console.log("Warpcode");
  console.log("A from-scratch local coding agent harness.");
  console.log("");
  console.log("Type your message. Use /exit to quit, /clear to reset history, /plan for read-only planning, or /skill list for skills.");
  console.log("");

  // ─── 主循环 ─────────────────────────────────────────────
  try {
    while (true) {
      const promptPrefix = currentMode === "plan" ? "(plan) > " : "> ";
      const userInput = (await rl.question(promptPrefix)).trim();

      if (!userInput) continue;

      if (userInput === "/exit") {
        return;
      }

      if (userInput === "/help") {
        console.log(HELP_TEXT);
        continue;
      }

      // 通用 /mode <name>：和 /plan、/normal 同一层，但允许切到 acceptEdits/bypassPermissions/dontAsk
      if (userInput === "/mode" || userInput.startsWith("/mode ")) {
        const target = userInput.slice("/mode".length).trim();
        const valid = ["default", "acceptEdits", "plan", "bypassPermissions", "dontAsk"];
        if (!target || !valid.includes(target)) {
          console.log(`Usage: /mode <${valid.join("|")}>`);
          continue;
        }
        runtime.setPermissionMode(target as PermissionMode, "user_command");
        continue;
      }

      // v0.16.1：/normal 切回默认模式；/plan 进入只读规划，/plan <text> 进入并发送消息。
      if (userInput === "/normal") {
        runtime.setPermissionMode("default", "user_command");
        continue;
      }
      if (userInput === "/plan" || userInput.startsWith("/plan ")) {
        runtime.setPermissionMode("plan", "user_command");
        const rest = userInput.slice("/plan".length).trim();
        if (rest) {
          await runtime.sendUserMessage(rest);
        }
        continue;
      }

      if (userInput === "/clear") {
        runtime.clearHistory();
        console.log("Chat history cleared.");
        continue;
      }

      if (userInput === "/skill" || userInput.startsWith("/skill ")) {
        const args = userInput.slice("/skill".length).trim().split(/\s+/).filter(Boolean);
        if (args.length !== 1) {
          console.log("Usage: /skill list | /skill unload | /skill <name>");
          continue;
        }

        const command = args[0];
        if (command === "list") {
          const skills = runtime.getSkills();
          console.log("Available skills:");
          for (const skill of skills) {
            const active = skill.active ? " *" : "";
            const visibility = skill.userInvocable ? "" : ", model-only";
            console.log(
              `  /skill ${skill.name}${active} - ${skill.description} (${skill.source}${visibility})`,
            );
          }
          continue;
        }

        try {
          if (command === "unload") {
            runtime.unloadSkill();
          } else {
            await runtime.loadSkill(command);
          }
        } catch (error) {
          console.log(`Error: ${error instanceof Error ? error.message : String(error)}`);
          console.log("Use /skill list to see available skills.");
        }
        continue;
      }

      // 交给 runtime 处理，事件监听器会实时渲染输出
      await runtime.sendUserMessage(userInput);
    }
  } finally {
    rl.close();
    await runtime.close();
  }
}
