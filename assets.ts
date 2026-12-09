/*
 * SelectMessages, a Vencord plugin
 * Copyright (c) 2026 JavierFlores09
 * SPDX-License-Identifier: MIT
 */

export type AttachmentMode = "files" | "embed" | "links";
export type MediaKind = "image" | "video" | "audio" | "other";

export interface AssetSource {
    name: string;
    url: string;
    mimeType?: string;
    previewKind?: "IMAGE" | "VIDEO" | "CLIP" | "AUDIO" | "PLAINTEXT_PREVIEW" | "OTHER" | "INVALID";
    image?: boolean;
    spoiler?: boolean;
}

export type ExportAsset = AssetSource & { kind: MediaKind; text?: string; } & (
    | { storage: "link"; }
    | { storage: "file"; path: string; }
    | { storage: "embedded"; mimeType: string; data: string; }
);

export type LoadAsset = (url: string, remainingBytes: number) => Promise<{
    bytes: Uint8Array<ArrayBuffer>;
    mimeType: string;
} | null>;

export interface AssetExporterOptions {
    mode: AttachmentMode | "clipboard";
    // Text attachments up to this size are also shown as code blocks.
    textLimit: number;
    // Whether Embed mode stores files that are not images or text, which Markdown cannot display.
    embedAll: boolean;
}

const MAX_EXPORT_BYTES = 128 * 1024 * 1024;
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif", "image/bmp"]);
const TEXT_EXTENSIONS = /\.(txt|log|md|markdown|csv|tsv|json|jsonl|ndjson|xml|html?|css|ya?ml|toml|ini|cfg|conf|properties|sql|svg|js|mjs|cjs|ts|tsx|jsx|py|sh|ps1|bat|cmd|c|cpp|h|java|kt|rs|go)$/i;
const TEXT_MIME = /^(?:text\/|application\/(?:[\w.+-]+\+)?(?:json|xml|javascript|yaml|toml)$)/;
const VIDEO_EXTENSIONS = /\.(mp4|webm|mov|m4v|ogv)$/i;
const AUDIO_EXTENSIONS = /\.(mp3|ogg|oga|opus|wav|flac|m4a|aac)$/i;

export function isImageAsset(asset: AssetSource) {
    if (asset.previewKind !== undefined) return asset.previewKind === "IMAGE";
    return asset.image ?? (IMAGE_TYPES.has(asset.mimeType ?? "") || /\.(png|jpe?g|gif|webp|avif|bmp)$/i.test(asset.name));
}

function mediaKind(source: AssetSource, mimeType = source.mimeType ?? ""): MediaKind {
    const { previewKind, name } = source;
    if (previewKind === "VIDEO" || previewKind === "CLIP") return "video";
    if (previewKind === "AUDIO") return "audio";
    if (previewKind !== undefined && previewKind !== "IMAGE") return "other";
    if (IMAGE_TYPES.has(mimeType) || (!mimeType && isImageAsset(source))) return "image";
    if (previewKind !== undefined) return "other";
    if (mimeType.startsWith("video/") || VIDEO_EXTENSIONS.test(name)) return "video";
    if (mimeType.startsWith("audio/") || AUDIO_EXTENSIONS.test(name)) return "audio";
    return "other";
}

function attachmentName(name: string) {
    const base = name.split(/[/\\]/).at(-1) ?? "";
    const cleaned = base.replace(/[^\p{L}\p{N}._-]+/gu, "-").replace(/^\.+|[. -]+$/g, "") || "attachment";
    const extension = /\.[a-z0-9]{1,12}$/i.exec(cleaned)?.[0] ?? "";
    // Drop a high surrogate left at the cut, which would make the path differ from the saved file name.
    return cleaned.length > 100 ? cleaned.slice(0, 100 - extension.length).replace(/[\uD800-\uDBFF]$/, "") + extension : cleaned;
}

function encodeBase64(bytes: Uint8Array) {
    if (typeof bytes.toBase64 === "function") return bytes.toBase64();
    const chunks: string[] = [];
    for (let offset = 0; offset < bytes.length; offset += 8192) {
        chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + 8192)));
    }
    return btoa(chunks.join(""));
}

function decodeText(bytes: Uint8Array) {
    try {
        const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        return text.includes("\0") ? undefined : text;
    } catch {
        return undefined;
    }
}

export function createAssetExporter({ mode, textLimit, embedAll }: AssetExporterOptions, loadAsset: LoadAsset, signal: AbortSignal) {
    const files: Record<string, Uint8Array<ArrayBuffer>> = {};
    const cache = new Map<string, ExportAsset>();
    let fileCount = 0;
    let remainingBytes = MAX_EXPORT_BYTES;
    let unavailable = 0;

    async function resolveAsset(source: AssetSource): Promise<ExportAsset> {
        signal.throwIfAborted();
        const { name, previewKind } = source;
        const declaredMime = source.mimeType?.split(";")[0].trim().toLowerCase() ?? "";
        const link: ExportAsset = { ...source, kind: mediaKind(source, declaredMime), storage: "link" };
        if (mode === "links") return link;

        const declaredText = previewKind === undefined
            ? TEXT_MIME.test(declaredMime) || TEXT_EXTENSIONS.test(name)
            : previewKind === "PLAINTEXT_PREVIEW";
        if (mode === "clipboard" && (!declaredText || textLimit <= 0)) return link;
        // Markdown viewers only show embedded images, so other binary files stay as links.
        const knownBinary = previewKind !== undefined || (!!declaredMime && declaredMime !== "application/octet-stream");
        if (mode === "embed" && !embedAll && link.kind !== "image" && !declaredText && knownBinary) return link;

        const key = JSON.stringify([source.url, name, declaredMime, previewKind, source.image, source.spoiler]);
        const cached = cache.get(key);
        if (cached) return cached;

        const limit = mode === "clipboard" ? Math.min(remainingBytes, textLimit) : remainingBytes;
        const loaded = limit > 0 ? await loadAsset(source.url, limit).catch(() => null) : null;
        signal.throwIfAborted();

        let asset: ExportAsset = link;
        if (!loaded) {
            unavailable++;
        } else {
            let { bytes, mimeType } = loaded;
            if (mimeType === "application/octet-stream") {
                const extension = name.split(".").pop()?.toLowerCase();
                const imageMime = `image/${extension === "jpg" ? "jpeg" : extension}`;
                mimeType = declaredMime && declaredMime !== "application/octet-stream" ? declaredMime
                    : isImageAsset(source) && IMAGE_TYPES.has(imageMime) ? imageMime : mimeType;
            }
            const kind = mediaKind(source, mimeType);
            const textLike = kind === "other" && (declaredText || (previewKind === undefined && TEXT_MIME.test(mimeType)));
            const text = textLike && bytes.length <= textLimit ? decodeText(bytes) : undefined;
            const base = { ...source, mimeType, kind, text };

            if (mode === "files") {
                const path = `attachments/${++fileCount}-${attachmentName(name)}`;
                files[path] = bytes;
                asset = { ...base, storage: "file", path };
            } else if (text !== undefined) {
                asset = { ...base, storage: "link" };
            } else if (mode === "embed" && (embedAll || kind === "image")) {
                asset = { ...base, storage: "embedded", data: encodeBase64(bytes) };
            }
            if (asset !== link) remainingBytes -= bytes.length;
        }
        cache.set(key, asset);
        return asset;
    }

    return { resolveAsset, files, get unavailable() { return unavailable; } };
}
