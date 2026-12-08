#!/usr/bin/env node
// Offline regression: run with npm run check:llm-provider.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import path from "node:path";
import vm from "node:vm";

const root = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(import.meta.url);
const ts = require("typescript");
const cache = new Map();
// Load real adapter/helpers; isolate browser logging and reject unexpected imports/network.
function load(name) {
    if (name === "api-log-store") return { pushApiLog() {} };
    assert.ok(["llm-provider-adapter", "api-helpers", "generation-parameters"].includes(name));
    if (cache.has(name)) return cache.get(name).exports;
    const filename = path.join(root, "lib", `${name}.ts`);
    const { outputText, diagnostics } = ts.transpileModule(readFileSync(filename, "utf8"), {
        fileName: filename,
        reportDiagnostics: true,
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    });
    assert.equal(diagnostics.filter(d => d.category === ts.DiagnosticCategory.Error).length, 0);
    const module = { exports: {} };
    cache.set(name, module);
    vm.runInNewContext(outputText, {
        module, exports: module.exports,
        require(specifier) {
            assert.ok(specifier.startsWith("./"));
            return load(specifier.slice(2));
        },
        fetch() { throw new Error("Network is forbidden in this regression"); },
    }, { filename });
    return module.exports;
}
const { buildProviderRequest, parseProviderResponse, parseProviderStreamDelta } = load("llm-provider-adapter");
const plain = value => JSON.parse(JSON.stringify(value));
const tools = [
    { name: "typed", description: "Typed schema", parameters: {
        type: "object", additionalProperties: false, required: ["count"],
        properties: {
            count: { type: "integer", enum: [0, 1, 2] },
            ratio: { type: "number", enum: [0.5, 1.5] },
            enabled: { type: "boolean", enum: [true, false] },
            label: { type: "string", enum: ["a", "b"] },
            nullable: { enum: [null, 1, false, "x"] },
            nested: { type: "object", additionalProperties: { type: "integer", enum: [1, 2] } },
            rows: { type: "array", items: { type: "object", additionalProperties: false,
                properties: { flag: { type: "boolean", enum: [false] } } } },
        },
    } },
    { name: "empty", description: "No arguments", parameters: { type: "object", properties: {}, additionalProperties: false } },
];
const messages = [
    { role: "system", content: "system" },
    { role: "user", content: "run" },
    { role: "assistant", content: "", toolCalls: [
        { id: "c1", name: "typed", args: { count: 1, enabled: false }, thoughtSignature: "sig-typed" },
        { id: "c2", name: "empty", args: {}, thoughtSignature: "sig-empty" },
    ] },
    { role: "tool", name: "typed", toolCallId: "c1", content: '{"ok":true}' },
    { role: "tool", name: "empty", toolCallId: "c2", content: "done" },
];
const original = JSON.stringify({ tools, messages });
const config = provider => ({ provider, apiKey: "offline-dummy", defaultModel: "test-model" });
let checks = 0;
function test(label, run) {
    run();
    checks++;
    console.log(`PASS ${label}`);
}
for (const stream of [false, true]) {
    test(`Google request stream=${stream}`, () => {
        const request = plain(buildProviderRequest(config("Google"), null, messages, { tools, stream }));
        assert.equal(request.providerKind, "gemini");
        assert.equal(request.url, `https://generativelanguage.googleapis.com/v1beta/models/test-model:${stream ? "streamGenerateContent?alt=sse&" : "generateContent?"}key=offline-dummy`);
        assert.deepEqual(request.headers, { "Content-Type": "application/json" });
        assert.deepEqual(request.body.tools, [{ functionDeclarations: tools.map(({ parameters, ...tool }) => ({ ...tool, parametersJsonSchema: parameters })) }]);
        assert.deepEqual(request.body.contents, [
            { role: "user", parts: [{ text: "run" }] },
            { role: "model", parts: messages[2].toolCalls.map(call => ({ functionCall: { name: call.name, args: call.args }, thoughtSignature: call.thoughtSignature })) },
            { role: "user", parts: messages.slice(3).map(message => ({ functionResponse: { name: message.name, response: { result: message.content } } })) },
        ]);
        assert.deepEqual(request.body.systemInstruction, { parts: [{ text: "system" }] });
    });
    for (const provider of ["OpenAI", "Anthropic"]) {
        test(`${provider} request stream=${stream}`, () => {
            const request = plain(buildProviderRequest(config(provider), null, messages, { tools, stream }));
            const anthropic = provider === "Anthropic";
            assert.equal(request.providerKind, anthropic ? "anthropic" : "openai-compatible");
            assert.equal(request.body.stream, stream || undefined);
            assert.deepEqual(request.body.tools, tools.map(({ parameters, ...tool }) => anthropic
                ? { ...tool, input_schema: parameters }
                : { type: "function", function: { ...tool, parameters } }));
            assert.deepEqual(request.body.messages, anthropic ? [
                { role: "user", content: [{ type: "text", text: "run" }] },
                { role: "assistant", content: messages[2].toolCalls.map(call => ({ type: "tool_use", id: call.id, name: call.name, input: call.args })) },
                { role: "user", content: messages.slice(3).map(message => ({ type: "tool_result", tool_use_id: message.toolCallId, content: message.content })) },
            ] : [messages[0], messages[1],
                { role: "assistant", content: null, tool_calls: messages[2].toolCalls.map(call => ({ id: call.id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.args) } })) },
                ...messages.slice(3).map(message => ({ role: "tool", tool_call_id: message.toolCallId, content: message.content })),
            ]);
        });
    }
    test(`OpenAI-compatible Gemini enum policy stream=${stream}`, () => {
        const request = plain(buildProviderRequest({ ...config("Custom"), baseUrl: "https://offline.invalid/v1", defaultModel: "gemini-test" }, null, messages, { tools, stream }));
        assert.equal(request.providerKind, "openai-compatible");
        const stringifyEnums = value => Array.isArray(value) ? value.map(stringifyEnums)
            : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, key === "enum" ? item.map(String) : stringifyEnums(item)])) : value;
        assert.deepEqual(request.body.tools, tools.map(tool => ({ type: "function", function: { ...tool, parameters: stringifyEnums(tool.parameters) } })));
    });
}
for (const stream of [false, true]) {
    for (const args of [undefined, {}, { count: 0, enabled: false }]) {
        test(`Google parse and replay stream=${stream} args=${JSON.stringify(args)}`, () => {
            const response = { candidates: [{ content: { parts: [
                { thought: true, text: "thinking" }, { text: "answer" },
                { functionCall: { name: "empty", ...(args === undefined ? {} : { args }) }, thoughtSignature: "signature" },
            ] } }] };
            const parsed = stream ? parseProviderStreamDelta("gemini", response) : parseProviderResponse("gemini", response);
            assert.equal(parsed.content, "answer");
            assert.equal(parsed.reasoning, "thinking");
            const calls = parsed.toolCallDeltas ?? parsed.toolCalls;
            assert.deepEqual(plain(calls[0].args), args ?? {});
            assert.equal(calls[0].thoughtSignature, "signature");
            const replay = plain(buildProviderRequest(config("Google"), null, [messages[1],
                { role: "assistant", content: parsed.content, reasoning: parsed.reasoning, toolCalls: calls },
                { role: "tool", name: "empty", toolCallId: calls[0].id, content: "done" },
            ], { tools, stream }));
            assert.deepEqual(replay.body.contents[1].parts, [
                { thought: true, text: "thinking" }, { text: "answer" },
                { functionCall: { name: "empty", args: args ?? {} }, thoughtSignature: "signature" },
            ]);
        });
    }
    test(`Google rejects invalid args stream=${stream}`, () => {
        for (const args of [null, [], "bad", 1]) {
            const response = { candidates: [{ content: { parts: [{ functionCall: { name: "bad", args } }] } }] };
            assert.throws(() => (stream ? parseProviderStreamDelta : parseProviderResponse)("gemini", response), /JSON object/);
        }
    });
}
test("OpenAI response and stream parsing unchanged", () => {
    const parsed = parseProviderResponse("openai-compatible", { choices: [{ message: {
        content: "answer", tool_calls: [{ id: "c1", function: { name: "empty", arguments: "{}" } }],
    } }] });
    assert.equal(parsed.content, "answer");
    assert.deepEqual(plain(parsed.toolCalls), [{ id: "c1", name: "empty", args: {} }]);
    assert.deepEqual(plain(parseProviderStreamDelta("openai-compatible", { choices: [{ delta: {
        tool_calls: [{ index: 2, id: "c1", function: { name: "typed", arguments: '{"count":' } }],
    } }] })), { content: "", reasoning: "", toolCallDeltas: [{ index: 2, id: "c1", name: "typed", argsText: '{"count":' }] });
});
test("Anthropic response and stream parsing unchanged", () => {
    const parsed = parseProviderResponse("anthropic", { content: [
        { type: "text", text: "answer" }, { type: "tool_use", id: "c1", name: "empty", input: {} },
    ] });
    assert.equal(parsed.content, "answer");
    assert.deepEqual(plain(parsed.toolCalls), [{ id: "c1", name: "empty", args: {} }]);
    assert.deepEqual(plain(parseProviderStreamDelta("anthropic", {
        type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "c1", name: "empty", input: {} },
    })), { content: "", reasoning: "", toolCallDeltas: [{ index: 2, id: "c1", name: "empty", args: {} }] });
    assert.deepEqual(plain(parseProviderStreamDelta("anthropic", {
        type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '{"count":' },
    })), { content: "", reasoning: "", toolCallDeltas: [{ index: 2, argsText: '{"count":' }] });
    assert.throws(() => parseProviderResponse("anthropic", { content: [{ type: "tool_use", name: "missing" }] }), /JSON object/);
});
test("Inputs remain unchanged", () => assert.equal(JSON.stringify({ tools, messages }), original));
console.log(`Passed ${checks} offline regression scenarios.`);
