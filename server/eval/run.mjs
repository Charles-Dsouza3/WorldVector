import "dotenv/config";
import { readFile } from "node:fs/promises";

const cases = JSON.parse(await readFile(new URL("./prompts.json", import.meta.url), "utf8"));
const base = (process.env.EVAL_BASE_URL ?? "http://localhost:4000").replace(/\/$/, "");
const token = process.env.STREAM_ACCESS_TOKEN;
const start = Number(process.env.EVAL_START ?? 1);
const runs = Number(process.env.EVAL_LIMIT ?? cases.length - start + 1);
const pace = Number(process.env.EVAL_PACE_SECONDS ?? 20);
const maxRetryWait = Number(process.env.EVAL_MAX_RETRY_WAIT_SECONDS ?? 75);
const traceEnabled = process.env.EVAL_TRACE === "1";
if (!Number.isInteger(start) || start < 1 || start > cases.length ||
  !Number.isInteger(runs) || runs < 1 || start + runs - 1 > cases.length) {
  throw new Error("Set EVAL_START to a 1-based case number and EVAL_LIMIT to the number of cases from that point.");
}
if (!Number.isFinite(pace) || pace < 0 || pace > 120) throw new Error("EVAL_PACE_SECONDS must be between 0 and 120.");
if (!Number.isFinite(maxRetryWait) || maxRetryWait < 0 || maxRetryWait > 900) {
  throw new Error("EVAL_MAX_RETRY_WAIT_SECONDS must be between 0 and 900.");
}

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const retryable = new Set(["rate_limited", "unavailable"]);
const fatal = new Set(["not_configured", "invalid_credentials", "api_unauthorized", "api_unavailable"]);
const selected = cases.slice(start - 1, start - 1 + runs);
let passed = 0;
let failed = 0;
let blocked = 0;

async function command({ prompt, tools }) {
  try {
    const response = await fetch(base + "/api/command", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: "Bearer " + token } : {}) },
      body: JSON.stringify({ text: prompt, evaluation: true, responseMode: tools.length === 1 ? "tool_evidence" : undefined }),
      signal: AbortSignal.timeout(65000),
    });
    if (response.status === 429) {
      return { modelIssue: { code: "rate_limited", retryAfterSeconds: Number(response.headers.get("retry-after") ?? 15) } };
    }
    if (response.status === 401) return { modelIssue: { code: "api_unauthorized" } };
    if (!response.ok) return { modelIssue: { code: "api_http_" + response.status } };
    return await response.json();
  } catch {
    return { modelIssue: { code: "api_unavailable" } };
  }
}

for (const [index, scenario] of selected.entries()) {
  let result = await command(scenario);
  let issue = result.modelIssue?.code;
  for (let retry = 0; retry < 2 && result.engine !== "llm" && retryable.has(issue); retry++) {
    const explicitDelay = result.modelIssue.retryAfterSeconds;
    const minimum = (issue === "rate_limited" ? 8 : 3) * 2 ** retry;
    const delay = Math.max(minimum, Number.isFinite(explicitDelay) ? Math.ceil(explicitDelay) + 2 : 0);
    if (delay > maxRetryWait) break;
    console.error(scenario.id + " " + issue + ". Retrying in " + delay + " seconds.");
    await pause(delay * 1000);
    result = await command(scenario);
    issue = result.modelIssue?.code;
  }
  const tools = result.tools ?? [];
  const missing = scenario.tools.filter(tool => !tools.includes(tool));
  const passedToolSelection = result.engine === "llm" && missing.length === 0;
  const missingActions = scenario.requiredActions?.filter(required => !(result.actions ?? []).some(action =>
    Object.entries(required).every(([key, value]) => action[key] === value)));
  const passedActions = missingActions === undefined ? undefined : result.engine === "llm" && missingActions.length === 0;
  const outcome = passedToolSelection && passedActions !== false ? "passed" :
    result.engine === "llm" || issue === "no_tool_call" ? "failed" : "blocked";
  if (outcome === "passed") passed++;
  else if (outcome === "failed") failed++;
  else blocked++;
  console.log(JSON.stringify({ id: scenario.id, prompt: scenario.prompt, outcome, passedToolSelection, missing, passedActions, missingActions,
    tools, actions: result.actions, reply: result.reply, answerMode: result.answerMode,
    modelCalls: result.evaluation?.modelCalls, evaluation: traceEnabled ? result.evaluation : undefined,
    issue: issue ?? (outcome === "blocked" ? "rules_fallback" : undefined),
    accuracyRubric: scenario.rubric }));
  const next = selected[index + 1];
  const quota = result.evaluation;
  const nextBudget = next?.tools.length > 1 ? 4400 : 1900;
  const resetWait = next && Number.isFinite(quota?.tokensRemaining) && quota.tokensRemaining < nextBudget &&
    Number.isFinite(quota.tokenResetSeconds) ? quota.tokenResetSeconds + 2 : 0;
  const providerWait = Math.max(resetWait, issue === "rate_limited" ? Math.ceil(result.modelIssue.retryAfterSeconds ?? 15) + 2 : 0);
  if (fatal.has(issue) || (issue === "rate_limited" && outcome === "blocked") || (next && providerWait > maxRetryWait)) {
    const restart = start + index + Number(outcome === "passed");
    const wait = providerWait > 0 ? " Wait at least " + providerWait + " seconds before rerunning." : "";
    console.error("Evaluation paused at " + scenario.id + ". Resume with EVAL_START=" + restart + "." + wait);
    break;
  }
  if (next) {
    if (providerWait > pace) console.error("Waiting " + providerWait + " seconds for Groq quota before " + next.id + ".");
    await pause(Math.max(pace, providerWait) * 1000);
  }
}

const attempted = passed + failed + blocked;
console.error(passed + "/" + attempted + " passed tool and action checks, " + failed + " failed, " + blocked + " blocked, " +
  (runs - attempted) + " unattempted. Review successful replies against the accuracy rubrics.");
process.exitCode = failed || blocked || attempted < runs ? 1 : 0;

