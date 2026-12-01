import EventEmitter, { once } from "node:events";
import { ChunkProcessor } from "./chunk_processor.mjs";

export function generateRandomString(length = 10) {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    let result = '';
    for (let i = 0; i < length; i++) {
        result += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    return result;
}

export function subsetCompare(obj1, obj2) {
    return isSubsetOfKeys(obj1, obj2) && isSubsetOfValues(obj1, obj2, true);
}

export function isSubsetOfKeys(obj1, obj2) {
    return Object.keys(obj1).every(key => {
        if (!Object.prototype.hasOwnProperty.call(obj2, key)) {
            return false;
        }
        const a = obj1[key];
        const b = obj2[key];
        if (a != null && b != null && typeof a === "object" && typeof b === "object") {
            return isSubsetOfKeys(a, b);
        }
        return true;
    });
}

export function isSubsetOfValues(obj1, obj2, throwOnFalse = false) {
    try {
        return _isSubsetOfValues(obj1, obj2, "");
    } catch (err) {
        if (throwOnFalse) {
            throw err;
        } else {
            return false;
        }
    }
}

function _isSubsetOfValues(obj1, obj2, parentChain = "") {
    return Object.keys(obj1).every(key => {
        parentChain = (parentChain === "" ? key : `${parentChain}/${key}`);
        if (!Object.prototype.hasOwnProperty.call(obj2, key)) {
            throw new Error(`Key ${key} not found in ${obj2}`);
        }
        const a = obj1[key];
        const b = obj2[key];
        if (a != null && b != null && typeof a === "object" && typeof b === "object") {
            _isSubsetOfValues(a, b, parentChain);
        } else {
            if (!Object.is(a, b)) {
               throw new Error(`Objects differ in key '${parentChain}': ${a}|${b}`);
            }
        }
    });
}

export function isSubset(obj1, obj2) {
    return Object.keys(obj1).every(key => {
        if (!Object.prototype.hasOwnProperty.call(obj2, key)) {
            return false;
        }
        let valueEq;
        const a = obj1[key];
        const b = obj2[key];
        if (a != null && b != null && typeof a === "object" && typeof b === "object") {
            valueEq = isSubset(a, b);
        } else {
            valueEq = a === b;
        }
        return valueEq;
    });
}

export function withTimeout(promise, ms, label) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            reject(new Error(`${label} timeout after ${ms}ms`));
        }, ms);
        promise.then(
            (result) => { clearTimeout(timer); resolve(result); },
            (error) => { clearTimeout(timer); reject(error); },
        );
    });
}

export async function raceEvents(eventList, timeoutMs, timeoutErrorText) {
    if (eventList.length === 0) {
        throw new Error("Must pass at least one event");
    }
    const ac = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
        timedOut = true;
        ac.abort();
    }, timeoutMs);
    try {
        const promises = eventList.map(async ({ emitter, eventName }) => {
            return once(emitter, eventName, { signal: ac.signal }).then(p => [eventName, p]);
        });
        return await Promise.race(promises);
    } catch (err) {
        if (timedOut) {
            throw new Error(timeoutErrorText ?? `raceEvents timed out after ${timeoutMs / 1000}s`);
        }
        throw err;
    } finally {
        clearTimeout(timer);
        ac.abort();
    }
}

export async function rpcCall(proc, args, timeoutMs = 10 * 60 * 1000, terminalLogger) {
    if (proc.exitCode !== null || proc.signalCode !== null) {
        throw new Error(`RPC call failed (${args.type}): process already exited: ${proc.exitCode ?? (proc.signalCode ? 'signal ' + proc.signalCode : proc.exitCode)}`);
    }
    const chunkProcessor = new ChunkProcessor(terminalLogger);
    const eventEmitter = new EventEmitter();
    const onData = (chunk) => {
        for (const record of chunkProcessor.getRecords(chunk)) {
            if (record.type === "response" && record.command === args.type && record.id === args.id) {
                eventEmitter.emit(args.type, record);
            }
        }
    };
    let stdinError = null;
    const onStdinError = (err) => { stdinError = err; };
    proc.stdout.on("data", onData);
    proc.stdin.on("error", onStdinError);
    try {
        proc.stdin.write(`${JSON.stringify(args)}\n`);
        const [type, payload] = await raceEvents(
            [
                { emitter: eventEmitter, eventName: args.type },
                { emitter: proc, eventName: "exit" }
            ],
            timeoutMs,
            `RPC call timed out after ${timeoutMs / 1000}s (${args.type})`
        );
        if (type !== args.type) {
            if (stdinError && proc.exitCode === null) {
                throw new Error(`RPC call failed (${args.type}): stdin: ${stdinError.message}`);
            }
            throw new Error(`RPC call failed (${args.type}): process exited: ${proc.exitCode ?? (payload[1] ? 'signal ' + payload[1] : payload[0])}`);
        }
        const response = payload[0];
        if (!response.success) {
            throw new Error(`RPC call failed (${args.type}): ${response.error}`);
        }
        return response.data;
    } finally {
        proc.stdout.off("data", onData);
        proc.stdin.off("error", onStdinError);
    }
}
