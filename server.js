import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";

const root = import.meta.dirname;
const config = path.join(root, ".env");
if (existsSync(config)) process.loadEnvFile(config);

const local = {
  url: process.env.LOCAL_LLM_URL || "http://localhost:11434/v1",
  model: process.env.LOCAL_LLM_MODEL || "qwen2.5:1.5b",
  key: process.env.LOCAL_LLM_API_KEY,
};
const localOnly = process.env.MAS_LOCAL_ONLY !== "0";
const generator = localOnly ? {
  ...local,
  model: process.env.LOCAL_GENERATOR_MODEL || "qwen2.5-coder:3b",
} : {
  url: process.env.FRONTIER_URL,
  model: process.env.FRONTIER_MODEL,
  key: process.env.FRONTIER_API_KEY,
};
const output = path.resolve(root, process.env.MAS_OUT_DIR || "output");

async function chat(provider, role, instruction, prompt, maxTokens, { allowPartial = false } = {}) {
  console.error(`MAS ${role} — ${provider.model}`);
  const response = await fetch(provider.url.replace(/\/+$/, "") + "/chat/completions", {
    method: "POST",
    signal: AbortSignal.timeout(120000),
    headers: {
      "Content-Type": "application/json",
      ...(provider.key && { Authorization: "Bearer " + provider.key }),
    },
    body: JSON.stringify({
      model: provider.model,
      max_tokens: maxTokens,
      messages: [
        { role: "system", content: instruction },
        { role: "user", content: prompt },
      ],
    }),
  });
  if (!response.ok) throw new Error(`${role}: HTTP ${response.status} (${provider.model})`);
  const choice = (await response.json()).choices?.[0];
  const content = choice?.message?.content?.trim();
  if (!content || (!allowPartial && choice.finish_reason === "length")) {
    throw new Error(role + ": пустой или неполный ответ");
  }
  return content;
}

const planSchema = z.array(z.object({
  title: z.string().trim().min(1),
  details: z.string().trim().min(1),
}));
function parsePlan(raw, count) {
  const body = raw.match(/\[[\s\S]*\]/)?.[0];
  if (!body) throw new Error("Ожидался JSON-массив шагов");
  return planSchema.length(count).parse(JSON.parse(body)).map((item, index) => ({
    ...item, file: `s${index + 1}.js`, fixes: 0,
  }));
}

let request = "";
let plan = [];
let index = 0;
let action = "plan_app";
const server = new McpServer({ name: "mas-orchestrator", version: "0.1.0" });
const reply = text => ({ content: [{ type: "text", text }] });
function next() {
  if (action === "done") return "Пайплайн завершён. Все файлы прошли node --check.";
  return `Делай: ${action} ${plan[index]?.file ?? ""}`.trim();
}

// Один процесс обслуживает один план. SDK может принять следующий запрос во время fetch.
let busy = false;
function tool(name, description, handler, inputSchema = {}) {
  server.registerTool(name, { description, inputSchema }, async args => {
    if (busy) throw new Error("Дождитесь завершения текущего вызова MAS.");
    if (name !== "plan_app" && name !== "next_step" && name !== action) throw new Error(next());
    busy = true;
    try {
      return reply(await handler(args));
    } finally {
      busy = false;
    }
  });
}

tool("next_step", "Use this to get the next required MAS tool. Repeat until finished.", next);

tool("plan_app", "Start or replace a MAS JavaScript project. Follow next_step until finished.", async args => {
  let steps;
  for (let attempt = 0; attempt < 2; attempt++) {
    const raw = await chat(local, "Планировщик",
      'Верни только JSON-массив объектов {"title":"название","details":"назначение и интерфейс файла"}. Один файл на шаг, зависимости раньше потребителей.',
      `${args.request}\nРовно ${args.steps} файлов Node.js ES modules: s1.js, s2.js и далее.`, 1000);
    try {
      steps = parsePlan(raw, args.steps);
      break;
    } catch (error) {
      if (attempt) throw error;
    }
  }
  request = args.request;
  plan = steps;
  index = 0;
  action = "generate_code";
  return plan.map(s => `${s.file}: ${s.title} — ${s.details}`).join("\n") + "\n" + next();
}, { request: z.string().trim().min(1), steps: z.number().int().min(2).max(5).default(3) });

function context() {
  return JSON.stringify({
    request,
    files: plan.map(({ file, title, details, code }, i) => ({
      file, title, details, code: i < index ? code : undefined,
    })),
    current: plan[index].file,
  });
}

tool("generate_code", "Combine independent local proposals using the configured code generator. Then call review_code.", async () => {
  if (!localOnly && (!generator.url || !generator.model || !generator.key)) {
    throw new Error("Укажите FRONTIER_URL, FRONTIER_MODEL и FRONTIER_API_KEY или MAS_LOCAL_ONLY=1 в .env и перезапустите MAS.");
  }
  const step = plan[index];
  let prompt = context();
  if (step.code) {
    prompt += "\nПредыдущий код:\n" + step.code + "\nprevious_output_rejected: " + step.feedback;
  }
  const [design, checks] = await Promise.all([
    chat(local, "Архитектор", "Предложи интерфейс текущего файла и согласуй импорты и экспорты. До трёх предложений без кода.", prompt, 300, { allowPartial: true }),
    chat(local, "Тестировщик", "Независимо предложи граничные случаи и тесты текущего файла. До трёх предложений без кода.", prompt, 300, { allowPartial: true }),
  ]);
  const raw = await chat(generator, "Генератор",
    "Сопоставь предложения и исправь ошибки. Верни один файл Node.js ES modules. Используй точные относительные пути с .js и встроенные модули. Не импортируй файл из самого себя.",
    prompt + "\nАрхитектор:\n" + design + "\nТестировщик:\n" + checks +
      `\nСейчас напиши исключительно ${step.file}: ${step.details}. Код остальных файлов в ответ не включай.`, 4096);
  const code = (raw.match(/```(?:js|javascript|mjs)?\s*\n([\s\S]*?)```/i)?.[1] ?? raw).trim();
  if (!code) throw new Error("Пустой код");
  step.code = code + "\n";
  action = "review_code";
  return step.file + "\n" + step.code + next();
});

tool("review_code", "Review the current file locally. Follow next_step for corrections or saving.", async () => {
  const step = plan[index];
  if (step.fixes >= 2) {
    action = "save_code";
    return "Лимит двух исправлений достигнут. " + next();
  }
  const verdict = await chat(local, "Ревьюер",
    "Проверь текущий файл, требования, импорты и экспорты. Ответ строго OK или FIX: конкретная ошибка.",
    context() + "\nКод:\n" + step.code, 300);
  if (/^OK[.!]?$/i.test(verdict)) {
    action = "save_code";
  } else if (/^FIX:\s*\S/i.test(verdict)) {
    step.feedback = verdict;
    step.fixes++;
    action = "generate_code";
  } else {
    throw new Error("Ревьюер должен вернуть OK или FIX: причина. Повторите review_code.");
  }
  return verdict + "\n" + next();
});

tool("save_code", "Save the current revision in the configured output directory, replacing the same filename.", async () => {
  const step = plan[index];
  mkdirSync(output, { recursive: true });
  const file = path.join(output, step.file);
  const temporary = file + "." + randomUUID();
  writeFileSync(temporary, step.code, { flag: "wx" });
  renameSync(temporary, file);
  action = "run_check";
  return file + "\n" + next();
});

tool("run_check", "Check syntax with node --check and advance only on success.", async () => {
  const step = plan[index];
  const file = path.join(output, step.file);
  if (!existsSync(file) || readFileSync(file, "utf8") !== step.code) {
    action = "save_code";
    throw new Error("Файл удалён или изменён. Проверьте изменения перед повторной записью. " + next());
  }
  try {
    execFileSync(process.execPath, ["--check", file], { stdio: "pipe" });
    // Only the calculator demo opts into executing generated code.
    if (process.env.MAS_CHECK_CALCULATOR === "1") {
      const checker = path.join(root, "check-calculator.js");
      execFileSync(process.execPath, [
        "--permission", "--allow-fs-read=" + checker,
        "--allow-fs-read=" + realpathSync(path.join(output, "s1.js")),
        "--allow-fs-read=" + realpathSync(file), checker, step.file,
      ], { cwd: output, env: {}, timeout: 5000, killSignal: "SIGKILL", stdio: "pipe" });
      console.error("Проверки калькулятора пройдены:", step.file);
    }
  } catch (error) {
    const diagnostic = error.stderr?.toString().trim() || error.message;
    if (diagnostic.includes("ERR_ACCESS_DENIED") || error.code === "ENOENT") {
      throw new Error(diagnostic);
    }
    step.feedback = diagnostic.slice(0, 1600);
    action = "generate_code";
    throw new Error(step.feedback + "\n" + next());
  }
  index++;
  action = index === plan.length ? "done" : "generate_code";
  return step.file + " ✓ node --check. " + next();
});

await server.connect(new StdioServerTransport());
