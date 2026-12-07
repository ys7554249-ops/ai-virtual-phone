"use client";

import { useEffect, useRef, useState, type MutableRefObject } from "react";
import { Check, ChevronDown, Image } from "lucide-react";
import { loadImageGenerationSettings, saveImageGenerationSettings } from "@/lib/settings-storage";
import { fetchImageGenerationModels, filterLikelyImageModels } from "@/lib/image-generation-service";
import { NOVELAI_COMMON_MODELS } from "@/lib/novelai-image-config";
import type { ImageGenerationSettings, OpenAiImagePreset } from "@/lib/settings-types";

type PromptDraft = { extraPrompt?: string; positivePrompt?: string; negativePrompt?: string };
export type ImagePromptDrafts = Record<string, PromptDraft>;

export function QuickImageGeneration({ draftsRef }: { draftsRef: MutableRefObject<ImagePromptDrafts> }) {
    const [settings, setSettings] = useState(loadImageGenerationSettings);
    const [drafts, setDrafts] = useState(draftsRef.current);
    const [models, setModels] = useState<Record<string, { source: OpenAiImagePreset; values: string[]; message: string; loading: boolean }>>({});
    const [feedback, setFeedback] = useState("");
    const [manualModel, setManualModel] = useState("");
    const requests = useRef(new Map<string, object>());
    const provider = settings.provider || "openai";
    const presets = provider === "novelai" ? settings.novelai?.presets || [] : settings.openaiPresets || [];
    const activeId = provider === "novelai" ? settings.novelai?.activePresetId : settings.activeOpenAiPresetId;
    const active = presets.find(p => p.id === activeId);
    const draftKey = `${provider}:${activeId}`;
    const draft = drafts[draftKey] || {};

    useEffect(() => {
        const reload = () => setSettings(loadImageGenerationSettings());
        window.addEventListener("settings-image-generation-updated", reload);
        reload();
        return () => {
            window.removeEventListener("settings-image-generation-updated", reload);
            requests.current.clear();
        };
    }, []);

    useEffect(() => { setManualModel(""); setFeedback(""); }, [draftKey]);

    function persist(change: (fresh: ImageGenerationSettings) => boolean) {
        try {
            const fresh = loadImageGenerationSettings();
            if (!change(fresh)) {
                setSettings(fresh);
                setFeedback("预设已变更，请重新选择；草稿仍保留。");
                return false;
            }
            saveImageGenerationSettings(fresh);
            setSettings(loadImageGenerationSettings());
            setFeedback("已保存，全局生效");
            return true;
        } catch {
            setFeedback("保存失败，请重试；草稿仍保留。");
            return false;
        }
    }

    function updatePreset(patch: PromptDraft & { model?: string }) {
        return persist(fresh => {
            const list = provider === "novelai" ? fresh.novelai?.presets : fresh.openaiPresets;
            const target = list?.find(p => p.id === activeId);
            if (!target) return false;
            Object.assign(target, patch);
            return true;
        });
    }

    function editPrompt(field: keyof PromptDraft, value: string) {
        const next = { ...drafts, [draftKey]: { ...draft, [field]: value } };
        draftsRef.current = next;
        setDrafts(next);
        setFeedback("");
    }

    function savePrompts() {
        if (!updatePreset(draft)) return;
        const next = { ...drafts };
        delete next[draftKey];
        draftsRef.current = next;
        setDrafts(next);
    }

    function sameSource(a: OpenAiImagePreset, b?: OpenAiImagePreset) {
        return !!b && a.apiKey === b.apiKey && a.baseUrl === b.baseUrl && a.requestMode === b.requestMode;
    }

    async function pullModels(id: string) {
        const source = loadImageGenerationSettings().openaiPresets?.find(p => p.id === id);
        if (!source) return;
        const token = {};
        requests.current.set(id, token);
        setModels(prev => ({ ...prev, [id]: { source, values: [], loading: true, message: "正在拉取模型…" } }));
        let values: string[] = [];
        let message: string;
        try {
            values = [...new Set(filterLikelyImageModels(await fetchImageGenerationModels(source)))];
            message = values.length ? `已拉取 ${values.length} 个模型` : "未找到模型，可手动输入。";
        } catch {
            message = "拉取失败，请检查连接和凭据后重试。";
        }
        if (requests.current.get(id) !== token) return;
        const current = loadImageGenerationSettings().openaiPresets?.find(p => p.id === id);
        if (!sameSource(source, current)) {
            setModels(prev => { const next = { ...prev }; delete next[id]; return next; });
            return;
        }
        setModels(prev => ({ ...prev, [id]: { source, values, loading: false, message } }));
    }

    return (
        <details className="quick-action-section quick-image-generation">
            <summary className="quick-action-section-heading"><span><Image size={16} />生图快捷配置</span><small>全局生效</small><ChevronDown size={14} /></summary>
            <div className="quick-action-tabs" aria-label="生图服务商">
                {(["openai", "novelai"] as const).map(value => <button key={value} type="button" data-active={provider === value}
                    onClick={() => persist(fresh => { fresh.provider = value; return true; })}>{value === "openai" ? "OpenAI" : "NovelAI"}</button>)}
            </div>
            <div className="quick-action-empty">{settings.enabled ? "生图已启用" : "生图当前未启用，可在生图设置中开启"}。提示词草稿切换后保留，点击保存后全局生效。</div>
            <div className="quick-action-option-list">
                {presets.length === 0 && <div className="quick-action-empty">暂无预设，请先在生图设置中配置。</div>}
                {presets.map(preset => {
                    const selected = preset.id === activeId;
                    const cached = models[preset.id];
                    const result = provider === "openai" && cached && sameSource(cached.source, preset as OpenAiImagePreset) ? cached : undefined;
                    const choices = [...new Set([preset.model, ...(provider === "novelai" ? NOVELAI_COMMON_MODELS : result?.values || [])].filter(Boolean))];
                    return <div key={preset.id}>
                        <div className="quick-action-api-row">
                            <button type="button" className="quick-action-option" data-selected={selected} onClick={() => persist(fresh => {
                                if (provider === "novelai") {
                                    if (!fresh.novelai?.presets.some(p => p.id === preset.id)) return false;
                                    fresh.novelai.activePresetId = preset.id;
                                } else {
                                    if (!fresh.openaiPresets?.some(p => p.id === preset.id)) return false;
                                    fresh.activeOpenAiPresetId = preset.id;
                                }
                                return true;
                            })}><span>{preset.name}</span>{selected && <Check size={15} />}</button>
                            {provider === "openai" && <button type="button" className="quick-action-clear-btn" aria-label={`拉取生图预设 ${preset.name} 的模型`}
                                disabled={result?.loading} onClick={() => void pullModels(preset.id)}>{result?.loading ? "拉取中…" : "拉取模型"}</button>}
                        </div>
                        {result?.message && <div className="quick-action-empty" role="status">{preset.name}：{result.message}</div>}
                        {selected && <div className="quick-action-api-models">
                            <label className="quick-action-select-wrap"><span>模型</span><div className="quick-action-select-shell">
                                <select aria-label="生图模型" value={preset.model} onChange={e => updatePreset({ model: e.target.value })}>
                                    {!preset.model && <option value="">请选择模型</option>}
                                    {choices.map(model => <option key={model} value={model}>{model}</option>)}
                                </select><ChevronDown size={16} />
                            </div></label>
                            {provider === "openai" && <><label className="quick-action-select-wrap"><span>手动模型</span><input value={manualModel} onChange={e => setManualModel(e.target.value)} placeholder={preset.model} /></label>
                                <button type="button" className="quick-action-clear-btn" disabled={!manualModel.trim()} onClick={() => { if (updatePreset({ model: manualModel.trim() })) setManualModel(""); }}>保存模型</button></>}
                            {(provider === "openai" ? ["extraPrompt"] as const : ["positivePrompt", "negativePrompt"] as const).map(field => <label className="quick-action-select-wrap" key={field}>
                                <span>{field === "extraPrompt" ? "附加提示词" : field === "positivePrompt" ? "正向提示词" : "负向提示词"}</span>
                                <textarea rows={3} value={draft[field] ?? (active as PromptDraft | undefined)?.[field] ?? ""} onChange={e => editPrompt(field, e.target.value)} />
                            </label>)}
                            <button type="button" className="quick-action-clear-btn" disabled={!Object.keys(draft).length} onClick={savePrompts}>保存提示词</button>
                            {!!Object.keys(draft).length && <div className="quick-action-empty">有未保存的提示词草稿</div>}
                        </div>}
                    </div>;
                })}
            </div>
            {feedback && <div className="quick-action-empty" role="status">{feedback}</div>}
        </details>
    );
}
