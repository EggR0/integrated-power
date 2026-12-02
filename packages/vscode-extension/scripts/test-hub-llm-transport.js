const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { judgeHubTodo } = require("../out/broker/localRunner");

const endpoint = "http://192.168.0.29:18082/v1";
const model = "Qwen3.8-27B-abliterated-AWQ";
const judgment = {
  status: "needs_clarification",
  category: "planning",
  domain: "core",
  questions: [{ question: "Which milestone should come first?" }],
};

function fakeRuntime(response = judgment, stateRoot) {
  const calls = [];
  let promptText = "";
  return {
    calls,
    stateRoot,
    get prompt() { return promptText; },
    runPowerShell: async (script, args, _cwd, env) => {
      calls.push({ script, args, env });
      if (script.endsWith("Invoke-vLLMJob.ps1") && args.includes("-ListModelsOnly")) {
        return { stdout: JSON.stringify([{ id: model, root: model }]), stderr: "" };
      }
      if (script.endsWith("Select-LocalLLMModel.ps1")) {
        return { stdout: JSON.stringify({ Status: "ready", SelectedModel: model, Provider: "vllm", Installed: true }), stderr: "" };
      }
      const promptPath = args[args.indexOf("-PromptFile") + 1];
      promptText = fs.readFileSync(promptPath, "utf8");
      const outputPath = args[args.indexOf("-OutputFile") + 1];
      fs.writeFileSync(outputPath, JSON.stringify(response), "utf8");
      return { stdout: "", stderr: "" };
    },
  };
}

async function main() {
  const previousEndpoint = process.env.INTEGRATED_POWER_HUB_TRIAGE_ENDPOINT;
  const previousApiKey = process.env.VLLM_API_KEY;
  const scratchRoot = fs.mkdtempSync(path.join(__dirname, ".hub-triage-test-"));
  process.env.INTEGRATED_POWER_HUB_TRIAGE_ENDPOINT = endpoint;
  process.env.VLLM_API_KEY = "must-not-be-forwarded";
  try {
    const runtime = fakeRuntime(judgment, scratchRoot);
    const result = await judgeHubTodo("Prepare the quarterly review", [
      { question: "Which quarter?", answer: "Q4" },
      { question: "An unanswered question", answer: " " },
    ], runtime);

    assert.deepStrictEqual(result, judgment);
    assert.strictEqual(runtime.calls.length, 3);
    const [inventory, selector, inference] = runtime.calls;
    assert.ok(inventory.args.includes("-ListModelsOnly"));
    assert.ok(inventory.args.includes("-DirectNoProxy"));
    assert.ok(inventory.args.includes("-NoCredentials"));
    assert.ok(inventory.args.includes(endpoint));
    assert.ok(selector.args.includes("-InstalledOnly"));
    assert.ok(selector.args.includes("-DisableHardwareDetection"));
    assert.ok(selector.args.includes("vllm"));
    assert.ok(selector.args.includes("user_default"));
    assert.ok(inference.args.includes("-RequireAvailableModel"));
    assert.ok(inference.args.includes("-DirectNoProxy"));
    assert.ok(inference.args.includes("-ReviewJson"));
    assert.ok(inference.args.includes("-NoCredentials"));
    assert.ok(inference.args.includes("8192"));
    assert.ok(inference.args.includes(endpoint));
    assert.strictEqual(inference.env.VLLM_API_KEY, "");
    assert.ok(inference.env.TEMP.startsWith(scratchRoot));
    assert.ok(runtime.prompt.includes("Prepare the quarterly review"));
    assert.ok(runtime.prompt.includes("Q4"));
    assert.ok(!runtime.prompt.includes("An unanswered question"));

    const malformed = fakeRuntime({ ...judgment, domain: "unknown" }, scratchRoot);
    await assert.rejects(() => judgeHubTodo("One task", [], malformed), /domain/i);

    const absent = fakeRuntime(judgment, scratchRoot);
    absent.runPowerShell = async (...args) => {
      absent.calls.push({ script: args[0], args: args[1], env: args[3] });
      return { stdout: JSON.stringify([{ id: "wrong-model", root: "wrong-model" }]), stderr: "" };
    };
    await assert.rejects(() => judgeHubTodo("One task", [], absent), /model/i);
    assert.strictEqual(absent.calls.length, 1);

    process.env.INTEGRATED_POWER_HUB_TRIAGE_ENDPOINT = "http://192.168.0.30:18082/v1";
    const wrongEndpoint = fakeRuntime(judgment, scratchRoot);
    await assert.rejects(() => judgeHubTodo("One task", [], wrongEndpoint), /endpoint/i);
    assert.strictEqual(wrongEndpoint.calls.length, 0);

    console.log("PASS: Hub triage uses exact selector/runner transport and rejects unsafe model or JSON results.");
  } finally {
    if (previousEndpoint === undefined) delete process.env.INTEGRATED_POWER_HUB_TRIAGE_ENDPOINT;
    else process.env.INTEGRATED_POWER_HUB_TRIAGE_ENDPOINT = previousEndpoint;
    if (previousApiKey === undefined) delete process.env.VLLM_API_KEY;
    else process.env.VLLM_API_KEY = previousApiKey;
    fs.rmSync(scratchRoot, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
