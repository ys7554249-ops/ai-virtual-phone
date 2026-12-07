import { buildRequestHeaders, determineBaseUrl, isNativeGoogleApi } from "./api-helpers";
import type { ApiConfig } from "./settings-types";

export async function fetchApiModels(config: ApiConfig): Promise<string[]> {
    const baseUrl = determineBaseUrl(config).trim();
    if (!baseUrl) throw new Error("缺少 Base URL");
    if (!config.apiKey) throw new Error("缺少 API Key");
    const url = new URL(baseUrl);
    const modelsPath = url.pathname.replace(/\/+$/, "").replace(/\/(chat\/completions|completions|embeddings|messages)$/i, "");
    url.pathname = /\/models$/i.test(modelsPath) ? modelsPath : `${modelsPath}/models`;
    const google = isNativeGoogleApi(config);
    const headers = google ? {} : buildRequestHeaders(config, baseUrl);
    if (google) url.searchParams.set("key", config.apiKey);
    const response = await fetch(url.toString(), { headers, signal: AbortSignal.timeout(30000) });
    if (!response.ok) throw new Error(`拉取失败（HTTP ${response.status}），请检查站点地址和密钥`);
    const data = await response.json();
    const entries = google ? data?.models : data?.data;
    if (!Array.isArray(entries)) throw new Error("返回数据格式不符合预期");
    return [...new Set(entries.map((entry: unknown) => {
        if (!entry || typeof entry !== "object") return "";
        const value = google ? (entry as { name?: unknown }).name : (entry as { id?: unknown }).id;
        return typeof value === "string" ? (google ? value.trim().replace(/^models\//, "") : value.trim()) : "";
    }).filter(Boolean))];
}
