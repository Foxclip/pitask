import EventEmitter from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { ChunkProcessor } from "./chunk_processor.mjs";
import { generateRandomString, withTimeout, isSubset } from "./common.mjs";
import { pathToFileURL } from "node:url";

const apiName = "openai-completions";
const providerName = "llama.cpp";
const modelName = "Qwen3.8-27B-UD-Q3_K_XL";
const baseUrl = "http://10.0.2.2:8080/v1";
const contextWindow = 262144;

// canned reply for prompts not listed in the scenarios table,
// so that every prompt always settles
const defaultThinkText = "I need to say hi";
const defaultText = "Hi!";

function splitWordsPreservingSpaces(text) {
    return text.match(/\s*\S+|\s+/g) ?? [];
}

const rpcTimeoutMs = 1000;

export class MockPiProcess {

    write = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);
    turnMessage;
    turnToolResults = [];
    agentMessages = [];
    sessionMessages = [];
    userMessageCount = 0;
    sessionCount = 1;
    sessionId = `session-id-${this.sessionCount}`;
    sessionFile = `/path/to/file-${this.sessionCount}.jsonl`;
    eventEmitter;
    chunkProcessor;
    scenarioMode = false;

    constructor(write) {
        if (write) {
            this.write = write;
        }
        this.eventEmitter = new EventEmitter();
        this.chunkProcessor = new ChunkProcessor();
        process.stdin.on("data", (chunk) => this.onDataArrive(chunk));
        this.startup();
    }

    writeObj(obj) {
        this.write(obj);
    }

    // pi process writes this on startup, so simulate it too
    startup() {
        this.writeObj({
            type: "extension_ui_request",
            id: "bd03171a-2bc7-4c86-b555-96698513b1dc",
            method: "setStatus",
            statusKey: "goal"
        });
    }

    onDataArrive(chunk) {
        const records = this.chunkProcessor.getRecords(chunk);
        for (const record of records) {
            if (record.type === "get_state") {
                this.sendState(record.id);
            }
            if (this.scenarioMode) {
                this.eventEmitter.emit("record", record);
            } else {
                this.handle(record);
            }
        }
    }

    handle(record) {
        if (record.type === "prompt") {
            this.promptResponse(record.id, record.message);
            this.think({ thinkText: defaultThinkText, messageText: defaultText });
            this.end();
        } else if (record.type === "steer") {
            this.steerResponse(record.id, record.message);
            this.think({ thinkText: defaultThinkText, messageText: defaultText });
            this.end();
        } else if (record.type === "new_session") {
            this.newSessionResponse(record.id, record.parentSession);
        } else if (record.type === "testScenario") {
            this.testScenarioResponse();
            this.runScenario(record.scenario);
        }
    }

    newSessionResponse(id, parentSession) {
        if (parentSession !== undefined && parentSession !== this.sessionFile) {
            throw new Error(`new_session parentSession mismatch: expected ${this.sessionFile}, got ${parentSession}`);
        }
        const previousSessionFile = this.sessionFile;
        this.sessionCount++;
        this.sessionId = `session-id-${this.sessionCount}`;
        this.sessionFile = `/path/to/file-${this.sessionCount}.jsonl`;
        this.userMessageCount = 0;
        this.agentMessages.length = 0;
        this.sessionMessages.length = 0;
        this.writeObj({
            type: "session_start",
            reason: "new",
            previousSessionFile
        });
        this.writeObj({
            id: id,
            type: "response",
            command: "new_session",
            success: true,
            data: { cancelled: false }
        });
    }

    testScenarioResponse() {
        this.writeObj({
            type: "response",
            command: "testScenario",
            success: true
        });
    }

    sendState(id) {
        this.writeObj({
            id: id,
            type: "response",
            command: "get_state",
            success: true,
            data: {
                model: {
                    id: modelName,
                    name: modelName,
                    api: apiName,
                    provider: providerName,
                    baseUrl: baseUrl,
                    reasoning: true,
                    thinkingLevelMap: {},
                    input: ["text", "image"],
                    cost: {},
                    contextWindow: contextWindow,
                    maxTokens: contextWindow,
                    compat: {}
                },
                thinkingLevel: "medium",
                isStreaming: false,
                isCompacting: false,
                steeringMode: "all",
                followUpMode: "one-at-a-time",
                sessionId: this.sessionId,
                sessionFile: this.sessionFile,
                autoCompactionEnabled: true,
                messageCount: 0,
                pendingMessageCount: 0
            }
        });
    }

    promptResponse(id, message) {
        this.writeObj({
            id: id,
            type: "response",
            command: "prompt",
            success: true,
            data: {
                disposition: "started"
            }
        });

        this.writeObj({ type: "agent_start" });
        this.writeObj({ type: "turn_start" });

        if (this.userMessageCount === 0) {
            let systemMessage = {
                role: "system",
                content: "",
                sections: {
                    preamble: "You are a coding assistant running inside pi",
                },
                timestamp: Date.now(),
                toolsAdded: []
            };
            this.writeObj({ type: "message_start", message: systemMessage });
            systemMessage.timestamp = Date.now();
            this.writeObj({ type: "message_end", message: systemMessage });
            this.agentMessages.push(systemMessage);
            this.sessionMessages.push(systemMessage);
        }

        this.emitUserMessage(message);
    }

    emitUserMessage(message) {
        let userMessage = {
            role: "user",
            content: [{ type: "text", text: message }],
            timestamp: Date.now()
        };
        this.writeObj({ type: "message_start", message: userMessage });
        userMessage.timestamp = Date.now();
        this.writeObj({ type: "message_end", message: userMessage });
        this.userMessageCount++;
        this.agentMessages.push(userMessage);
        this.sessionMessages.push(userMessage);
    }

    emitSteerResponse(id, message) {
        this.writeObj({
            type: "queue_update",
            steering: [message],
            followUp: []
        });
        this.writeObj({
            id: id,
            type: "response",
            command: "steer",
            success: true,
            data: { disposition: "queued" }
        });
    }

    steerResponse(id, message) {
        this.emitSteerResponse(id, message);
        this.writeObj({ type: "agent_start" });
        this.writeObj({ type: "turn_start" });
        this.writeObj({
            type: "queue_update",
            steering: [],
            followUp: []
        });
        this.emitUserMessage(message);
    }

    // Steer while the agent is already running: no new agent_start/turn_start,
    // the run just continues; delivery happens via consumeSteering on a turn
    steerResponseBusy(id, message) {
        this.emitSteerResponse(id, message);
    }

    consumeSteering(message) {
        // pi clears the queue before emitting the user message, so the
        // empty queue_update precedes it
        this.writeObj({
            type: "queue_update",
            steering: [],
            followUp: []
        });
        this.emitUserMessage(message);
    }

    think({ thinkText, tools = [], messageText }) {
        let content = [];
        const toolCalls = [];
        const responseId = `chatcmpl-${generateRandomString(32)}`;
        let thinkContentIndex;
        let messageContentIndex;

        // message start
        this.writeObj({
            type: "message_start",
            message: {
                role: "assistant",
                content: [],
                api: apiName,
                provider: providerName,
                model: modelName,
                usage: {},
                stopReason: "pending",
                timestamp: Date.now()
            }   
        });

        if (thinkText) {
            thinkContentIndex = content.length;
            // thinking start
            this.writeObj({
                type: "message_update",
                usage: {},
                assistantMessageEvent: {
                    type: "thinking_start",
                    contentIndex: thinkContentIndex
                }
            });
            // thinking delta
            const words = splitWordsPreservingSpaces(thinkText);
            for (const word of words) {
                this.writeObj({
                    type: "message_update",
                    usage: {},
                    assistantMessageEvent: {
                        type: "thinking_delta",
                        contentIndex: thinkContentIndex,
                        delta: word
                    }
                });
            }
            content.push({
                type: "thinking",
                thinking: thinkText,
                thinkingSignature: "reasoning_content"
            });
        }
        
        if (messageText) {
            messageContentIndex = content.length;
            // text start
            this.writeObj({
                type: "message_update",
                usage: {},
                assistantMessageEvent: {
                    type: "text_start",
                    contentIndex: messageContentIndex
                }
            });
            // text delta
            const textWords = splitWordsPreservingSpaces(messageText);
            for (const word of textWords) {
                this.writeObj({
                    type: "message_update",
                    usage: {},
                    assistantMessageEvent: {
                        type: "text_delta",
                        contentIndex: messageContentIndex,
                        delta: word
                    }
                });
            }
            content.push({
                type: "text",
                text: messageText
            });
        }

        // entries are pushed in the end loop (same order), so the final index of
        // the i-th tool call is content.length + i
        for (let i = 0; i < tools.length; i++) {
            const tool = tools[i];
            const toolCall = {
                id: generateRandomString(32),
                name: tool.name,
                args: tool.args,
                contentIndex: content.length + i
            };
            toolCalls.push(toolCall);
            const toolText = tool.text ?? JSON.stringify(tool.args);
            // toolcall start
            this.writeObj({
                type: "message_update",
                usage: {},
                assistantMessageEvent: {
                    type: "toolcall_start",
                    contentIndex: toolCall.contentIndex,
                    id: toolCall.id,
                    toolName: toolCall.name
                }
            });
            // toolcall delta
            const toolWords = splitWordsPreservingSpaces(toolText);
            for (const word of toolWords) {
                this.writeObj({
                    type: "message_update",
                    usage: {},
                    assistantMessageEvent: {
                        type: "toolcall_delta",
                        contentIndex: toolCall.contentIndex,
                        delta: word
                    }
                });
            }
        }

        // thinking end
        if (thinkText) {
            this.writeObj({
                type: "message_update",
                usage: {},
                assistantMessageEvent: {
                    type: "thinking_end",
                    contentIndex: thinkContentIndex,
                    content: thinkText
                }
            });
        }

        // text end
        if (messageText) {
            this.writeObj({
                type: "message_update",
                usage: {},
                assistantMessageEvent: {
                    type: "text_end",
                    contentIndex: messageContentIndex,
                    content: messageText
                }
            });
        }

        // toolcall ends: one per tool call
        for (const toolCall of toolCalls) {
            this.writeObj({
                type: "message_update",
                usage: {},
                assistantMessageEvent: {
                    type: "toolcall_end",
                    contentIndex: toolCall.contentIndex,
                    toolCall: {
                        type: "toolCall",
                        id: toolCall.id,
                        name: toolCall.name,
                        arguments: toolCall.args
                    }
                }
            });
            content.push({
                type: "toolCall",
                id: toolCall.id,
                name: toolCall.name,
                arguments: toolCall.args
            });
        }

        // message end
        const stopReason = toolCalls.length > 0 ? "toolUse" : "stop";
        const rawStopReason = toolCalls.length > 0 ? "tool_calls" : "stop";
        const message = {
            role: "assistant",
            content: content,
            api: apiName,
            provider: providerName,
            model: modelName,
            usage: {},
            stopReason: stopReason,
            timestamp: Date.now(),
            responseId: responseId,
            rawStopReason: rawStopReason,
            durationMs: 0,
            thinkingLevel: "medium"
        }
        this.turnMessage = message;
        this.writeObj({
            type: "message_end",
            message: message
        });
        this.agentMessages.push(message);
        this.sessionMessages.push(message);

        return toolCalls.map((toolCall) => toolCall.id);
    }

    toolExecute(toolCallId, toolName, toolArgs, toolResult) {
        // tool_execution_start
        this.writeObj({
            type: "tool_execution_start",
            toolCallId: toolCallId,
            toolName: toolName,
            args: toolArgs
        });

        // tool_execution_update
        const toolResultLines = toolResult.split("\n");
        let lineBuffer = "";
        this.writeObj({
            type: "tool_execution_update",
            toolCallId: toolCallId,
            toolName: toolName,
            args: toolArgs,
            partialResult: { content: [] } // first update has no details
        });
        for (const line of toolResultLines) {
            lineBuffer += `${line}\n`;
            this.writeObj({
                type: "tool_execution_update",
                toolCallId: toolCallId,
                toolName: toolName,
                args: toolArgs,
                partialResult: {
                    content: [
                        {
                            type: "text",
                            text: lineBuffer
                        }
                    ],
                    details: {}
                }
            });
        }

        // tool_execution_end
        this.writeObj({
            type: "tool_execution_end",
            toolCallId: toolCallId,
            toolName: toolName,
            result: {
                content: [
                    {
                        type: "text",
                        text: toolResult
                    }
                ],
                structuredContent: {
                    output: toolResult,
                    truncated: false,
                    exit_code: 0,
                    wall_time_seconds: 0
                }
            },
            isError: false,
            durationMs: 0
        });

        let toolResultMessage = {
            role: "toolResult",
            toolCallId: toolCallId,
            toolName: toolName,
            content: [
                {
                    type: "text",
                    text: toolResult
                }
            ],
            isError: false,
            durationMs: 0,
            timestamp: Date.now()
        }
        
        this.writeObj({ type: "message_start", message: toolResultMessage });
        toolResultMessage.timestamp = Date.now();
        this.writeObj({ type: "message_end", message: toolResultMessage });
        this.agentMessages.push(toolResultMessage);
        this.sessionMessages.push(toolResultMessage);

        this.turnToolResults.push(toolResultMessage);
    }

    turnStart() {
        this.writeObj({ type: "turn_start" });
    }

    endTurn() {
        this.writeObj({
            type: "turn_end",
            message: this.turnMessage,
            toolResults: this.turnToolResults
        });
        this.turnMessage = null;
        this.turnToolResults.length = 0;
    }

    endAgent() {
        this.writeObj({
            type: "agent_end",
            messages: this.agentMessages,
            willRetry: false
        });
        this.agentMessages.length = 0;
    }

    settle() {
        this.writeObj({
            type: "agent_settled",
            aborted: false
        });
    }

    end() {
        this.endTurn();
        this.endAgent();
        this.settle();
    }

    waitForRecord(expectedRecord) {
        return new Promise((resolve, reject) => {
            const onRecord = (record) => {
                if (isSubset(expectedRecord, record)) {
                    this.eventEmitter.off("record", onRecord);
                    resolve(record);
                }
            };
            this.eventEmitter.on("record", onRecord);
        });
    }

    async runScenario(scenario) {
        this.scenarioMode = true;
        // one scenario file can serve several mock processes (the Worker and the
        // Judge in the launch test): each process waits only for the steps whose
        // role matches its own (set by session.mjs via PITASK_MOCK_ROLE);
        // harness-driven mocks have no role and get steps without one
        const role = process.env.PITASK_MOCK_ROLE;
        const mockSteps = scenario.steps.filter((step) =>
            step.from === "mock" && (step.role ?? null) === (role ?? null));
        if (mockSteps.length === 0) {
            throw new Error(`no scenario steps for role ${role ?? "<none>"}`);
        }
        for (const step of mockSteps) {
            const record = await withTimeout(this.waitForRecord(step.on), rpcTimeoutMs, `waiting for scenario step ${JSON.stringify(step.on)}`);
            if (step.on.type === "prompt") {
                this.promptResponse(record.id, record.message);
            } else if (step.on.type === "steer") {
                this.steerResponse(record.id, record.message);
            } else if (step.on.type === "new_session") {
                this.newSessionResponse(record.id, record.parentSession);
                continue;
            } else if (step.on.type === "get_state") {
                // response already sent from onDataArrive; just sync here
                continue;
            } else {
                throw new Error(`Unknown record type: ${step.on.type}`);
            }
            const turns = step.turn ?? [];
            let turnIndex = 0;
            for (const turnStep of turns) {
                if (turnStep.sleep) {
                    await new Promise((resolve) => setTimeout(resolve, turnStep.sleep));
                    continue;
                }
                if (turnStep.awaitSteer) {
                    const steerRecord = await withTimeout(this.waitForRecord(turnStep.awaitSteer), rpcTimeoutMs);
                    this.steerResponseBusy(steerRecord.id, steerRecord.message);
                    continue;
                }
                if (turnStep.writeFile) {
                    writeFileSync(turnStep.writeFile.path, turnStep.writeFile.content, "utf8");
                    continue;
                }
                if (turnIndex > 0) {
                    this.turnStart();
                }
                turnIndex++;
                if (turnStep.consumeSteering) {
                    this.consumeSteering(turnStep.consumeSteering);
                }
                const tools = turnStep.tools ?? [];
                const toolCallIds = this.think({
                    thinkText: turnStep.think,
                    messageText: turnStep.text,
                    tools
                });
                for (let i = 0; i < tools.length; i++) {
                    this.toolExecute(toolCallIds[i], tools[i].name, tools[i].args, tools[i].result);
                }
                this.endTurn();
            }
            this.endAgent();
            this.settle();
        }
    }

}

// CLI mode: run as a standalone mock pi rpc process.
// PITASK_MOCK_SCENARIO (a scenario file path) lets processes spawned outside
// the test harness (e.g. by main.mjs in the launch tests) run scenarios too;
// PITASK_MOCK_ROLE (set by session.mjs) names the process (Worker/Judge) so a
// shared scenario file can address its steps per process
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const mock = new MockPiProcess();
    const scenarioPath = process.env.PITASK_MOCK_SCENARIO;
    if (scenarioPath) {
        const scenario = JSON.parse(readFileSync(scenarioPath, "utf8"));
        // fail loudly on a missing step or empty role: the parent is blocked in
        // an RPC call, so the mock must die — process.exit, not just exitCode,
        // because the open stdin pipe would otherwise keep the process alive
        mock.runScenario(scenario).catch((err) => {
            process.stderr.write(`scenario error: ${err.message}\n`);
            process.exit(1);
        });
    }
}
