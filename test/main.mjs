import test from "node:test";
import assert from "node:assert";
import { spawn } from "node:child_process";
import { ChunkProcessor } from "../chunk_processor.mjs";
import { rpcCall, withTimeout, isSubset } from "../common.mjs";
import { readFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import {time} from "node:console";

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
        this.rpcProcess.on("data", (chunk) => this.onDataArrive(chunk));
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
                if (isSubset(expectedRecord, record)) {
                    this.eventEmitter.off("record", onRecord);
                    resolve(record);
                }
            };
            this.eventEmitter.on("record", onRecord);
        });
    }

    waitForSequence(records) {
        return new Promise((resolve, reject) => {
            if (this.rpcProcess.exitCode !== null || this.rpcProcess.signalCode !== null) {
                reject(new Error("Process already exited"));
            }
            const recordQueue = [...records];
            const timeoutFunc = () => {
                assert.fail(`waitForSequence timed out waiting for ${recordQueue[0]}`)
            };
            let timeout;
            const resetTimeout = () => {
                clearTimeout(timeout);
                timeout = setTimeout(timeoutFunc, rpcCallTimeoutMs);
            };
            resetTimeout();
            const onRecord = (record) => {
                const expectedRecord = recordQueue[0];
                if (isSubset(expectedRecord, record)) {
                    resetTimeout();
                    recordQueue.shift();
                    if (recordQueue.length === 0) {
                        resolve();
                        this.eventEmitter.off("record", onRecord);
                    }
                }
            };
            this.eventEmitter.on("record", onRecord);
        });
    }

    async waitForMessage(message) {
        while (true) {
            const record = await this.waitForRecord({ type: "message_end" });
            if (this.getMessageText(record.message) === message) {
                return record.message;
            }
        }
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
        const testSteps = scenario.steps.filter((step) => {
            step.from === "test";
        });
        for (const step of testSteps) {
            const waitPromise = this.waitForSequence(step.events);
            const rpcResult = await rpcCall(step.rpc, rpcCallTimeoutMs);
            assert(isSubset(rpcResult, step.expect));
            await waitPromise;
        }
        
    }

}

test("rpc session path test", async (t) => {
    const testRunner = new TestRunner(t);
    const rpcProcess = testRunner.spawnRpcProcess();
    const sessionPath = (await rpcCall(testRunner.rpcProcess, {
        type: "get_state"
    }, rpcCallTimeoutMs)).sessionFile;
    assert.strictEqual(sessionPath, "/path/to/file.jsonl");
});

test("rpc prompt test", async (t) => {
    const testRunner = new TestRunner(t);
    const rpcProcess = testRunner.spawnRpcProcess();
    const messagePromise = testRunner.waitForMessage("Hi!");
    await testRunner.sendPrompt("Hello");
    const message = await withTimeout(messagePromise, rpcCallTimeoutMs, "waitForMessage");
    assert.strictEqual(testRunner.getMessageText(message), "Hi!");
});

test("rpc scenario test", async (t) => {
    const scenario = JSON.parse(readFileSync("test/scenarios/hello.json", "utf8"));
    const testRunner = new TestRunner(t);
    const rpcProcess = testRunner.spawnRpcProcess();
    testRunner.runScenario(scenario);
});
