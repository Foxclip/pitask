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

test("main.mjs launch test", async (t) => {
    // launch main.mjs end-to-end with mock pi and --cycle 0 (no Judge)
    const workDir = mkdtempSync(path.join(os.tmpdir(), "pitask-main-test-"));
    writeFileSync(path.join(workDir, "TASK.md"), "test task");
    const proc = spawn("node", [mainPath, "--cycle", "0"], {
        cwd: workDir,
        env: { ...process.env, PITASK_MOCK_PI: "1" },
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
    assert.strictEqual(meta.judgeCycleTime, "0");
    assert.strictEqual(meta.taskPath, path.join(workDir, "TASK.md"));
    assert.strictEqual(readFileSync(path.join(runDir, "TASK.md"), "utf8"), "test task");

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

