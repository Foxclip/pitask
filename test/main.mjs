import test from "node:test";
import assert from "node:assert";
import { spawn } from "node:child_process";
import { ChunkProcessor } from "../chunk_processor.mjs";
import { rpcCall, withTimeout, isSubset } from "../common.mjs";
import { readFileSync, writeFileSync, mkdtempSync, readdirSync, existsSync, rmSync } from "node:fs";
import { EventEmitter } from "node:events";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const mainPath = fileURLToPath(new URL("../main.mjs", import.meta.url));

const rpcCallTimeoutMs = 100;
const mainLaunchTimeoutMs = 10000;

class TestRunner {

    test;
    rpcProcess;
    chunkProcessor;
    eventEmitter;

    constructor(test) {
        this.test = test;
        this.eventEmitter = new EventEmitter();
        this.chunkProcessor = new ChunkProcessor();
    }

    spawnRpcProcess() {
        this.rpcProcess = spawn("node", ["mock-pi.mjs"], { stdio: ["pipe", "pipe", "inherit"] });
        this.test.after(() => this.rpcProcess.kill());
        assert.strictEqual(this.rpcProcess.exitCode, null);
        assert.strictEqual(this.rpcProcess.signalCode, null);
        this.rpcProcess.stdout.on("data", (chunk) => this.onDataArrive(chunk));
        this.rpcProcess.on("error", (e) => assert.fail(`RPC process error: ${e.message}`));
        return this.rpcProcess;
    }

    async sendPrompt(prompt) {
        return (await rpcCall(this.rpcProcess, {
            id: "prompt-1",
            type: "prompt",
            message: prompt
        }, rpcCallTimeoutMs));
    }

    onDataArrive(chunk) {
        const records = this.chunkProcessor.getRecords(chunk);
        for (const record of records) {
            this.eventEmitter.emit("record", record);
        }
    }

    waitForRecord(expectedRecord) {
        return new Promise((resolve, reject) => {
            if (this.rpcProcess.exitCode !== null || this.rpcProcess.signalCode !== null) {
                reject(new Error("Process already exited"));
            }
            const onRecord = (record) => {
                const wait = expectedRecord.wait;
                const compare = expectedRecord.compare;
                let matched;
                try {
                    matched = isSubset(wait, record) && isSubset(compare, record, true);
                } catch (err) {
                    this.eventEmitter.off("record", onRecord);
                    reject(err);
                    return;
                }
                if (matched) {
                    this.eventEmitter.off("record", onRecord);
                    resolve(record);
                }
            };
            this.eventEmitter.on("record", onRecord);
        });
    }

    waitForSequence(records) {
        return new Promise((resolve, reject) => {
            if (!records || records.length === 0) {
                resolve();
                return;
            }
            if (this.rpcProcess.exitCode !== null || this.rpcProcess.signalCode !== null) {
                reject(new Error("Process already exited"));
            }
            const recordQueue = [...records];
            let timeout;
            const resetTimeout = () => {
                clearTimeout(timeout);
                timeout = setTimeout(() => {
                    this.eventEmitter.off("record", onRecord);
                    reject(new Error(`waitForSequence timed out waiting for ${JSON.stringify(recordQueue[0].wait)}`));
                }, rpcCallTimeoutMs);
            };
            resetTimeout();
            const onRecord = (record) => {
                const wait = recordQueue[0].wait;
                const compare = recordQueue[0].compare;
                let matched;
                try {
                    matched = isSubset(wait, record) && isSubset(compare, record, true);
                } catch (err) {
                    clearTimeout(timeout);
                    this.eventEmitter.off("record", onRecord);
                    reject(err);
                    return;
                }
                if (matched) {
                    resetTimeout();
                    recordQueue.shift();
                    if (recordQueue.length === 0) {
                        clearTimeout(timeout);
                        this.eventEmitter.off("record", onRecord);
                        resolve();
                    }
                }
            };
            this.eventEmitter.on("record", onRecord);
        });
    }

    async waitForSpecificMessage(message) {
        return this.waitForRecord(
            {
                wait: { type: "message_end", message: { role: "assistant" } },
                compare: {
                    message: {
                        content: [
                            {
                                type: "text",
                                text: message
                            }
                        ]
                    }
                }
            }
        );
    }

    async rpcCall(args, timeoutMs) {
        return (await rpcCall(this.rpcProcess, args, timeoutMs));
    }

    async runScenario(scenario) {
        await this.rpcCall({
            type: "testScenario",
            scenario: scenario
        }, rpcCallTimeoutMs);
        const testSteps = scenario.steps.filter((step) => step.from === "test");
        for (const step of testSteps) {
            const waitPromise = this.waitForSequence(step.events);
            // the mismatch may reject before the await below; surface it there instead of as unhandledRejection
            waitPromise.catch(() => {});
            const rpcResult = await this.rpcCall(step.rpc, rpcCallTimeoutMs);
            assert(isSubset(step.expect, rpcResult, true));
            await waitPromise;
        }
        
    }

}

test("rpc session path test", async (t) => {
    const testRunner = new TestRunner(t);
    testRunner.spawnRpcProcess();
    const sessionPath = (await rpcCall(testRunner.rpcProcess, {
        type: "get_state"
    }, rpcCallTimeoutMs)).sessionFile;
    assert.strictEqual(sessionPath, "/path/to/file-1.jsonl");
});

test("rpc prompt test", async (t) => {
    const testRunner = new TestRunner(t);
    testRunner.spawnRpcProcess();
    const messagePromise = testRunner.waitForSpecificMessage("Hi!");
    await testRunner.sendPrompt("Hello");
    await withTimeout(messagePromise, rpcCallTimeoutMs, testRunner.waitForSpecificMessage.name);
});

test("scenario test", async (t) => {
    const scenario = JSON.parse(readFileSync("test/scenarios/hello.json", "utf8"));
    const testRunner = new TestRunner(t);
    testRunner.spawnRpcProcess();
    await testRunner.runScenario(scenario);
});

test("tool test", async (t) => {
    const scenario = JSON.parse(readFileSync("test/scenarios/hello-tool.json", "utf8"));
    const testRunner = new TestRunner(t);
    testRunner.spawnRpcProcess();
    await testRunner.runScenario(scenario);
});

test("multi-tool test", async (t) => {
    const scenario = JSON.parse(readFileSync("test/scenarios/hello-multi-tool.json", "utf8"));
    const testRunner = new TestRunner(t);
    testRunner.spawnRpcProcess();
    await testRunner.runScenario(scenario);
});

test("settle test", async (t) => {
    const scenario = JSON.parse(readFileSync("test/scenarios/settle.json", "utf8"));
    const testRunner = new TestRunner(t);
    testRunner.spawnRpcProcess();
    await testRunner.runScenario(scenario);
});

test("steer test", async (t) => {
    const scenario = JSON.parse(readFileSync("test/scenarios/steer.json", "utf8"));
    const testRunner = new TestRunner(t);
    testRunner.spawnRpcProcess();
    await testRunner.runScenario(scenario);
});

test("steer-busy test", async (t) => {
    const scenario = JSON.parse(readFileSync("test/scenarios/steer-busy.json", "utf8"));
    const testRunner = new TestRunner(t);
    testRunner.spawnRpcProcess();
    await testRunner.runScenario(scenario);
});

test("new-session test", async (t) => {
    const scenario = JSON.parse(readFileSync("test/scenarios/new-session.json", "utf8"));
    const testRunner = new TestRunner(t);
    testRunner.spawnRpcProcess();
    await testRunner.runScenario(scenario);
});

// spawns main.mjs in a temp dir with mock pi, waits for it to exit, checks the
// run dir skeleton, and returns { workDir, runDir, meta } for further assertions
async function launchMain(t, args, extraEnv) {
    const workDir = mkdtempSync(path.join(os.tmpdir(), "pitask-main-test-"));
    writeFileSync(path.join(workDir, "TASK.md"), "test task");
    const proc = spawn("node", [mainPath, ...args], {
        cwd: workDir,
        env: { ...process.env, PITASK_MOCK_PI: "1", ...extraEnv },
        stdio: ["ignore", "inherit", "inherit"]
    });
    t.after(() => proc.kill());
    t.after(() => rmSync(workDir, { recursive: true, force: true }));

    const exitCode = await withTimeout(new Promise((resolve, reject) => {
        proc.on("exit", (code, signal) => {
            if (signal) {
                reject(new Error(`main.mjs killed by signal ${signal}`));
            } else {
                resolve(code);
            }
        });
        proc.on("error", (err) => reject(new Error(`main.mjs failed to start: ${err.message}`)));
    }), mainLaunchTimeoutMs, "main.mjs launch");
    assert.strictEqual(exitCode, 0);

    // exactly one run dir was created
    const runsDir = path.join(workDir, ".pitask", "runs");
    assert.deepStrictEqual(readdirSync(runsDir), ["run1"]);
    const runDir = path.join(runsDir, "run1");

    // metadata and task file
    const meta = JSON.parse(readFileSync(path.join(runDir, "meta.json"), "utf8"));
    assert.strictEqual(meta.taskPath, path.join(workDir, "TASK.md"));
    assert.strictEqual(readFileSync(path.join(runDir, "TASK.md"), "utf8"), "test task");
    return { workDir, runDir, meta };
}

test("main.mjs launch test", async (t) => {
    // launch main.mjs end-to-end with mock pi and --cycle 0 (no Judge)
    const { runDir, meta } = await launchMain(t, ["--cycle", "0"], {});
    assert.strictEqual(meta.judgeCycleTime, "0");

    // Worker got the task, replied and settled
    const workerLog = readFileSync(path.join(runDir, "worker.log"), "utf8");
    assert.ok(workerLog.includes('"text":"Hi!"'), `worker did not reply:\n${workerLog}`);
    assert.ok(workerLog.includes('"type":"agent_settled"'), `worker did not settle:\n${workerLog}`);

    // no Judge: no Judge log file, no Judge lines in terminal log
    assert.ok(!existsSync(path.join(runDir, "judge.log")), "judge.log exists although Judge should not run");
    const terminalLog = readFileSync(path.join(runDir, "terminal.log"), "utf8");
    assert.ok(terminalLog.includes("Starting Worker process..."), `worker was not started:\n${terminalLog}`);
    assert.ok(!terminalLog.includes("Judge"), `Judge ran:\n${terminalLog}`);
});

test("main.mjs launch judge test", async (t) => {
    // same as the launch test, but with --cycle 1s: the judge timer starts right
    // after the Worker's task prompt is sent (run.mjs launch()) and refires every
    // second while the Worker is alive. The mock Worker replies, then sleeps 1.5s
    // without settling, so one Judge cycle runs (t=1s) while the Worker is busy,
    // then the Worker settles before the next cycle and main.mjs exits. Worker and
    // Judge mocks both load the launch-judge scenario; the mock waits only for
    // steps whose "role" field matches its own role (PITASK_MOCK_ROLE)
    const scenarioPath = fileURLToPath(new URL("./scenarios/launch-judge.json", import.meta.url));
    const { runDir, meta } = await launchMain(t, ["--cycle", "1s"], { PITASK_MOCK_SCENARIO: scenarioPath });
    assert.strictEqual(meta.judgeCycleTime, "1s");

    // Worker got the task, replied and settled
    const workerLog = readFileSync(path.join(runDir, "worker.log"), "utf8");
    assert.ok(workerLog.includes('"text":"Hi!"'), `worker did not reply:\n${workerLog}`);
    assert.ok(workerLog.includes('"type":"agent_settled"'), `worker did not settle:\n${workerLog}`);

    // Judge ran: log exists, got the judge prompt, replied with a DECISION line and settled
    const judgeLog = readFileSync(path.join(runDir, "judge.log"), "utf8");
    assert.ok(judgeLog.includes("one cycle of the judge"), `judge did not get its prompt:\n${judgeLog}`);
    assert.ok(judgeLog.includes('"text":"DECISION: OK"'), `judge did not reply with a DECISION line:\n${judgeLog}`);
    assert.ok(judgeLog.includes('"type":"agent_settled"'), `judge did not settle:\n${judgeLog}`);

    // verdict OK is the skip branch: recorded in the terminal log, no side effects
    const terminalLog = readFileSync(path.join(runDir, "terminal.log"), "utf8");
    assert.ok(terminalLog.includes("Starting Worker process..."), `worker was not started:\n${terminalLog}`);
    assert.ok(terminalLog.includes("Starting Judge process..."), `judge was not started:\n${terminalLog}`);
    assert.ok(terminalLog.includes("Judge verdict: OK"), `judge verdict was not recorded:\n${terminalLog}`);
    assert.ok(terminalLog.includes("Shutting down Judge process..."), `judge was not shut down:\n${terminalLog}`);
});

test("main.mjs launch judge multi-cycle test", async (t) => {
    // the Judge timer refires every second while the Worker is alive (run.mjs
    // setJudgeTimer). The mock Worker replies, then sleeps 2.5s without settling,
    // so exactly two Judge cycles run (t=1s, t=2s), after which the Worker
    // settles, the run ends and main.mjs exits. Worker and Judge mocks both load
    // the judge-multi-cycle scenario; the mock waits only for steps whose "role"
    // field matches its own role (PITASK_MOCK_ROLE)
    const scenarioPath = fileURLToPath(new URL("./scenarios/judge-multi-cycle.json", import.meta.url));
    const { runDir, meta } = await launchMain(t, ["--cycle", "1s"], { PITASK_MOCK_SCENARIO: scenarioPath });
    assert.strictEqual(meta.judgeCycleTime, "1s");
    const count = (haystack, needle) => haystack.split(needle).length - 1;

    // Worker got the task, replied, stayed busy for the sleep, then settled
    const workerLog = readFileSync(path.join(runDir, "worker.log"), "utf8");
    assert.ok(workerLog.includes('"text":"Hi!"'), `worker did not reply:\n${workerLog}`);
    assert.ok(workerLog.includes('"type":"agent_settled"'), `worker did not settle:\n${workerLog}`);

    // exactly two Judge cycles ran: each got the judge prompt, replied with a
    // DECISION line and settled
    const judgeLog = readFileSync(path.join(runDir, "judge.log"), "utf8");
    assert.strictEqual(count(judgeLog, "one cycle of the judge"), 2, `judge prompt count:\n${judgeLog}`);
    assert.strictEqual(count(judgeLog, '"text":"DECISION: OK"'), 2, `judge verdict count:\n${judgeLog}`);
    assert.strictEqual(count(judgeLog, '"type":"agent_settled"'), 2, `judge settled count:\n${judgeLog}`);

    // verdict OK is the skip branch: recorded in the terminal log, no side effects
    const terminalLog = readFileSync(path.join(runDir, "terminal.log"), "utf8");
    assert.ok(terminalLog.includes("Starting Worker process..."), `worker was not started:\n${terminalLog}`);
    assert.strictEqual(count(terminalLog, "Starting Judge process..."), 2, `judge start count:\n${terminalLog}`);
    assert.strictEqual(count(terminalLog, "Judge verdict: OK"), 2, `verdict count:\n${terminalLog}`);
    assert.strictEqual(count(terminalLog, "Shutting down Judge process..."), 2, `judge shutdown count:\n${terminalLog}`);
});

test("main.mjs launch judge nudge test", async (t) => {
    // Judge NUDGE verdict: the Judge mock writes NUDGE-1.md into the run
    // directory and replies "DECISION: NUDGE: ...". run.mjs then reads the
    // file and delivers its content to the Worker — the Worker is still busy
    // (not settled), so it goes in as a steer. The Worker mock stays busy
    // (reply, sleep, await steer), takes the steer, then settles, the run
    // ends and main.mjs exits. Worker and Judge mocks both load the
    // judge-nudge scenario; the mock waits only for steps whose "role" field
    // matches its own role (PITASK_MOCK_ROLE)
    const scenarioPath = fileURLToPath(new URL("./scenarios/judge-nudge.json", import.meta.url));
    const { runDir, meta } = await launchMain(t, ["--cycle", "1s"], { PITASK_MOCK_SCENARIO: scenarioPath });
    assert.strictEqual(meta.judgeCycleTime, "1s");

    // the Judge mock wrote the nudge file into the run directory
    const nudgeContent = "Stop re-running the failing command. Read its output and fix the root cause.";
    const nudgeFile = path.join(runDir, "NUDGE-1.md");
    assert.ok(existsSync(nudgeFile), "NUDGE-1.md was not written to the run directory");
    assert.strictEqual(readFileSync(nudgeFile, "utf8"), nudgeContent);

    // Worker got the task, replied, took the nudge as a steer and settled
    const workerLog = readFileSync(path.join(runDir, "worker.log"), "utf8");
    assert.ok(workerLog.includes('"text":"Hi!"'), `worker did not reply:\n${workerLog}`);
    assert.ok(workerLog.includes(`"steering":["${nudgeContent}"]`), `worker did not get the nudge as a steer:\n${workerLog}`);
    assert.ok(workerLog.includes('"type":"agent_settled"'), `worker did not settle:\n${workerLog}`);

    // Judge got the prompt, wrote NUDGE-1.md, replied with the NUDGE verdict and settled
    const judgeLog = readFileSync(path.join(runDir, "judge.log"), "utf8");
    assert.ok(judgeLog.includes("one cycle of the judge"), `judge did not get its prompt:\n${judgeLog}`);
    assert.ok(judgeLog.includes('"text":"DECISION: NUDGE: stop re-running the failing command, fix the root cause"'), `judge did not reply with a NUDGE verdict:\n${judgeLog}`);
    assert.ok(judgeLog.includes('"type":"agent_settled"'), `judge did not settle:\n${judgeLog}`);

    // the verdict was acted on: file content steered to the busy Worker
    const terminalLog = readFileSync(path.join(runDir, "terminal.log"), "utf8");
    assert.ok(terminalLog.includes("Starting Worker process..."), `worker was not started:\n${terminalLog}`);
    assert.ok(terminalLog.includes("Starting Judge process..."), `judge was not started:\n${terminalLog}`);
    assert.ok(terminalLog.includes("Judge verdict: NUDGE: stop re-running the failing command, fix the root cause"), `judge verdict was not recorded:\n${terminalLog}`);
    assert.ok(terminalLog.includes("Sending steer message to Worker..."), `nudge was not sent as a steer:\n${terminalLog}`);
    assert.ok(terminalLog.includes("Steer queued"), `steer was not queued:\n${terminalLog}`);
    assert.ok(terminalLog.includes("Shutting down Judge process..."), `judge was not shut down:\n${terminalLog}`);
});

