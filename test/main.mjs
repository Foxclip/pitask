import test from "node:test";
import assert from "node:assert";
import { spawn } from "node:child_process";
import { ChunkProcessor } from "../chunk_processor.mjs";
import { rpcCall, withTimeout, subsetCompare, isSubsetOfKeys, isSubsetOfValues } from "../common.mjs";
import { readFileSync } from "node:fs";
import { EventEmitter } from "node:events";

const rpcCallTimeoutMs = 1000;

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
                if (isSubsetOfValues(wait, record, false) && isSubsetOfValues(compare, record, true)) {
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
            }
            if (this.rpcProcess.exitCode !== null || this.rpcProcess.signalCode !== null) {
                reject(new Error("Process already exited"));
            }
            const recordQueue = [...records];
            const timeoutFunc = () => {
                assert.fail(`waitForSequence timed out waiting for ${JSON.stringify(recordQueue[0])}`);
            };
            let timeout;
            const resetTimeout = () => {
                clearTimeout(timeout);
                timeout = setTimeout(timeoutFunc, rpcCallTimeoutMs);
            };
            resetTimeout();
            const onRecord = (record) => {
                const wait = recordQueue[0].wait;
                const compare = recordQueue[0].compare;
                if (isSubsetOfValues(wait, record, false) && isSubsetOfValues(compare, record, true)) {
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

    async waitForMessage(message) {
        return this.waitForRecord(
            {
                wait: { type: "message_end" },
                compare: {
                    message: {
                        role: "assistant",
                        content: [{ type: "text", text: message }]
                    }
                }
            }
        );
    }

    getMessageText(message) {
        if (typeof message.content === "string") {
            return message.content;
        }
        const text = message.content.find((c) => c.type === "text");
        return text?.text;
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
            const rpcResult = await this.rpcCall(step.rpc, rpcCallTimeoutMs);
            assert(
                subsetCompare(step.expect, rpcResult),
                `Unexpected RPC call result:\nCall: ${JSON.stringify(step.rpc)}\nResult: ${JSON.stringify(rpcResult)}`
            );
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
    assert.strictEqual(sessionPath, "/path/to/file.jsonl");
});

test("rpc prompt test", async (t) => {
    const testRunner = new TestRunner(t);
    testRunner.spawnRpcProcess();
    const messagePromise = testRunner.waitForMessage("Hi!");
    await testRunner.sendPrompt("Hello");
    const message = await withTimeout(messagePromise, rpcCallTimeoutMs, "waitForMessage");
    assert.strictEqual(testRunner.getMessageText(message), "Hi!");
});

test("rpc scenario test", async (t) => {
    const scenario = JSON.parse(readFileSync("test/scenarios/hello.json", "utf8"));
    const testRunner = new TestRunner(t);
    testRunner.spawnRpcProcess();
    await testRunner.runScenario(scenario);
});

test("rpc scenario tool test", async (t) => {
    const scenario = JSON.parse(readFileSync("test/scenarios/hello-tool.json", "utf8"));
    const testRunner = new TestRunner(t);
    testRunner.spawnRpcProcess();
    await testRunner.runScenario(scenario);
});

