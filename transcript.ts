/*
 * SelectMessages, a Vencord plugin
 * Copyright (c) 2026 JavierFlores09
 * SPDX-License-Identifier: MIT
 */

import { getUserSettingLazy } from "@api/UserSettings";
import type { Embed, Message } from "@vencord/discord-types";
import { findByCodeLazy } from "@webpack";
import { strToU8, zipSync } from "fflate";

import { AssetSource, AttachmentMode, createAssetExporter, ExportAsset, LoadAsset } from "./assets";
import { ExportField, MessageField, renderTemplate } from "./template";

export const DEFAULT_TEMPLATE = "[<time>] <username> <guild_tag>: <message><nl><images><nl><attachments><nl><embeds>";
export const DEFAULT_EXPORT_HEADER = "Selected Discord messages";
export const DEFAULT_EXPORT_FILE_NAME = "discord-messages-<id>";
export const EXPORT_FORMAT_OPTIONS = [
    { label: "HTML", value: "html" as const },
    { label: "JSON", value: "json" as const },
    { label: "Markdown", value: "markdown" as const }
];

export type FileFormat = typeof EXPORT_FORMAT_OPTIONS[number]["value"];

export interface TranscriptMessage {
    message: Message;
    visibleLinks: ReadonlySet<string>;
    embedOverrides: ReadonlyMap<string, boolean>;
}

export interface Layout {
    template: string;
    formatTimestamp: (iso: string, pattern?: string) => string;
}

interface ExportOptions {
    channel: { guildId: string; channelId: string; channelName?: string; guildName?: string; };
    format: FileFormat;
    attachmentMode: AttachmentMode;
    zip: boolean;
    textLimit: number;
    layout: Layout;
    headerTemplate: string;
    fileNameTemplate: string;
}

type ExportedTranscript = { name: string; unavailable: number; } & (
    | { bytes: Uint8Array<ArrayBuffer>; }
    | { files: Record<string, Uint8Array<ArrayBuffer>>; }
);

interface TranscriptEmbed {
    title?: string;
    description?: string;
    author?: string;
    footer?: string;
    fields: { name: string; value: string; }[];
    url?: string;
}

interface TranscriptRecord<Asset extends AssetSource = AssetSource> {
    id: string;
    url: string;
    timestamp: string;
    displayTimestamp: string;
    author: { id?: string; name: string; username?: string; displayName?: string; nickname?: string; guildTag?: string; };
    content: string;
    embeds: TranscriptEmbed[];
    attachments: Asset[];
}

type RenderFormat = "text" | "html" | "markdown" | "clipboard";

export function messageParts(message: Message) {
    return [message, ...(message.messageSnapshots ?? []).map(snapshot => snapshot.message)];
}

export type MessagePart = ReturnType<typeof messageParts>[number];

const inlineAttachmentMedia = getUserSettingLazy<boolean>("textAndImages", "inlineAttachmentMedia");
const classifyAttachment = findByCodeLazy('"PLAINTEXT_PREVIEW":"OTHER"', '"INVALID"');

function attachmentPreview(attachment: Message["attachments"][number]): AssetSource["previewKind"] {
    try {
        return classifyAttachment(attachment, inlineAttachmentMedia!.getSetting());
    } catch {
        // Fall back to attachment metadata when Discord changes its preview helper.
        return undefined;
    }
}

function hasVisibleLink(entry: TranscriptMessage, url?: string) {
    return !!url && URL.canParse(url) && entry.visibleLinks.has(new URL(url).href);
}

// Whether the message text already shows this link. Visible links are only known for messages
// that were on screen when selected, so the raw text is checked as well.
function linksTo(entry: TranscriptMessage, text: string, url?: string) {
    return !!url && (hasVisibleLink(entry, url) || text.includes(url));
}

export function includesEmbed(entry: TranscriptMessage, part: MessagePart, embed: Embed) {
    const override = entry.embedOverrides.get(embed.id);
    if (override !== undefined) return override;
    const text = messageText(part) ?? "";
    if (!text.trim()) return true;
    // Link previews repeat a link from the text. Other embeds, such as those sent by bots, carry their own content.
    const urls = [embed.url, embed.video?.url, embed.image?.url, ...(embed.images ?? []).map(image => image.url), embed.thumbnail?.url];
    return !urls.some(url => linksTo(entry, text, url));
}

function messageText(part: { content: string; poll?: Message["poll"]; }) {
    if (!part.poll) return part.content;
    return [
        part.content,
        part.poll.question.text,
        ...part.poll.answers.map(answer => `• ${answer.poll_media.text ?? answer.poll_media.emoji?.name ?? ""}`)
    ].filter(Boolean).join("\n");
}

function embedText(embed: TranscriptEmbed) {
    return [
        embed.author,
        embed.title,
        embed.description,
        ...embed.fields.map(({ name, value }) => [name, value].filter(Boolean).join("\n")),
        embed.footer,
        embed.url
    ].filter(Boolean).join("\n");
}

function embedImages(embed: Embed): AssetSource[] {
    const mediaOnly = embed.type === "image" || embed.type === "gifv" ||
        (embed.type === "rich" && ![embed.author?.name, embed.rawTitle, embed.rawDescription, embed.fields?.length, embed.footer?.text].some(Boolean));
    if (!mediaOnly) return [];

    const media = [embed.image, ...(embed.images ?? []), embed.thumbnail];
    const urls = new Set<string>();
    return media.flatMap(image => {
        const url = image?.proxyURL || image?.url;
        if (!url || urls.has(url)) return [];
        urls.add(url);
        const path = URL.canParse(url) ? new URL(url).pathname : "";
        const fileName = path.split("/").at(-1);
        return [{ name: fileName || embed.rawTitle || "Embedded image", url, mimeType: image?.contentType, image: true }];
    });
}

function prepareRecord(entry: TranscriptMessage, guildId: string, layout: Layout): TranscriptRecord {
    const { message } = entry;
    const timestamp = new Date(Number((BigInt(message.id) >> 22n) + 1420070400000n)).toISOString();
    const { id, username, globalName, primaryGuild } = message.author ?? {};
    const nickname = message.nick || undefined;
    const displayName = globalName || username;
    const embeds: TranscriptEmbed[] = [];
    const attachments: AssetSource[] = [];
    const body: string[] = [];

    for (const [index, part] of messageParts(message).entries()) {
        const text = [
            messageText(part),
            ...(part.stickerItems ?? []).map(sticker => `Sticker: ${sticker.name}`)
        ].filter(Boolean).join("\n");
        if (index) body.push("Forwarded message");
        if (text) body.push(text);

        for (const attachment of part.attachments ?? []) {
            attachments.push({
                name: attachment.filename,
                url: attachment.url,
                mimeType: attachment.content_type,
                previewKind: attachmentPreview(attachment),
                spoiler: attachment.spoiler || attachment.filename.startsWith("SPOILER_")
            });
        }

        for (const embed of part.embeds ?? []) {
            if (!includesEmbed(entry, part, embed)) continue;
            const source = embed.video?.url || embed.url;
            const card = {
                author: embed.author?.name,
                title: embed.rawTitle,
                description: embed.rawDescription,
                fields: (embed.fields ?? []).map(field => ({ name: field.rawName, value: field.rawValue })),
                footer: embed.footer?.text,
                url: hasVisibleLink(entry, source) ? undefined : source
            };
            if (embedText(card)) embeds.push(card);
            attachments.push(...embedImages(embed));
        }
    }

    return {
        id: message.id,
        url: `https://discord.com/channels/${guildId}/${message.channel_id}/${message.id}`,
        timestamp,
        displayTimestamp: layout.formatTimestamp(timestamp),
        author: {
            id, name: nickname || displayName || "Unknown author", username, displayName, nickname,
            guildTag: primaryGuild?.identityEnabled ? primaryGuild.tag : undefined
        },
        content: body.join("\n\n"),
        embeds,
        attachments
    };
}

function plainText(value: string) {
    return value;
}

function escapeHtml(value: string) {
    return value.replace(/[&<>"']/g, character => ({
        "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;"
    })[character]!);
}

function escapeMarkdown(value: string) {
    return value.replace(/[\\`*_[\]<>]/g, "\\$&");
}

function httpUrl(url?: string) {
    if (!url || !URL.canParse(url)) return;
    const parsed = new URL(url);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") return parsed.href;
}

function htmlLink(url: string | undefined, text: string) {
    return url ? `<a href="${escapeHtml(url)}" rel="noreferrer">${escapeHtml(text)}</a>` : escapeHtml(text);
}

function markdownLink(url: string | undefined, text: string, image = false) {
    const label = escapeMarkdown(text);
    return url ? `${image ? "!" : ""}[${label}](<${url.replace(/[<>\s]/g, encodeURIComponent)}>)` : label;
}

function codeBlock(text: string) {
    let length = 3;
    for (const match of text.matchAll(/`+/g)) length = Math.max(length, match[0].length + 1);
    const fence = "`".repeat(length);
    return `${fence}\n${text}\n${fence}`;
}

// Discord does not render HTML, so tags and entities in Markdown text are escaped to show as typed.
// Only "<" followed by what can start HTML needs escaping. Inline code, <https://...> autolinks, and
// Discord's mentions, emoji, and timestamps (<@id>, <#id>, <:name:id>, <a:name:id>, <t:time:style>) are kept as they are.
const MARKDOWN_HTML = /(`+)[\s\S]*?[^`]\1(?!`)|<(?=[A-Za-z/!?])(?!https?:\/\/[^\s<>]+>|a:\w+:\d+>|t:-?\d+(?::\w)?>)|&(?=#?\w+;)/g;

function escapeInlineHtml(text: string) {
    return text.replace(MARKDOWN_HTML, match =>
        match.startsWith("`") ? match : `\\${match}`
    );
}

// Discord shows every line break, while Markdown joins consecutive lines unless the line ends with a hard break.
function hardBreaks(text: string) {
    const lines = text.split("\n");
    return lines.map((line, index) => line.trim() && lines[index + 1]?.trim() ? `${line}  ` : line).join("\n");
}

// Converts Discord message text to Markdown, leaving fenced code blocks untouched.
function markdownText(text: string) {
    const output: string[] = [];
    let prose: string[] = [];
    let fence: string | undefined;
    const flush = () => {
        if (prose.length) output.push(hardBreaks(escapeInlineHtml(prose.join("\n"))));
        prose = [];
    };
    for (const line of text.split("\n")) {
        const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
        if (fence) {
            output.push(line);
            if (marker?.[0] === fence[0] && marker.length >= fence.length && !line.trim().slice(marker.length).trim()) fence = undefined;
        } else if (marker) {
            flush();
            fence = marker;
            output.push(line);
        } else {
            prose.push(line);
        }
    }
    flush();
    return output.join("\n");
}

function renderAsset(asset: ExportAsset, format: RenderFormat) {
    const url = asset.storage === "file" ? asset.path : httpUrl(asset.url);
    const { text, kind } = asset;
    if (format === "text" || (format === "clipboard" && text === undefined)) return url ? `${asset.name}: ${url}` : asset.name;
    if (format === "clipboard") return `${asset.name}\n\n${codeBlock(text!)}`;

    const destination = asset.storage === "embedded" ? `data:${asset.mimeType};base64,${asset.data}` : url;
    // Discord's CDN links expire and are blocked by the export's content policy, so only local media is shown inline.
    const local = asset.storage !== "link";

    if (format === "markdown") {
        const link = markdownLink(destination, asset.name, local && kind === "image" && !asset.spoiler);
        const body = text === undefined ? link : `${link}\n\n${codeBlock(text)}`;
        return asset.spoiler ? `Spoiler: ${body}` : body;
    }

    const source = escapeHtml(destination ?? "");
    let body: string;
    if (text !== undefined) {
        body = `<div>${htmlLink(destination, asset.name)}</div><pre><code>${escapeHtml(text)}</code></pre>`;
    } else if (local && kind === "image") {
        body = `<img src="${source}" alt="${escapeHtml(asset.name)}">`;
    } else if (local && (kind === "video" || kind === "audio")) {
        // Repeating an embedded data URI in the caption link would double the file size.
        const caption = asset.storage === "file" ? htmlLink(destination, asset.name) : escapeHtml(asset.name);
        body = `<${kind} controls preload="metadata" src="${source}" title="${escapeHtml(asset.name)}"></${kind}><div>${caption}</div>`;
    } else if (asset.storage === "embedded") {
        body = `<a href="${source}" download="${escapeHtml(asset.name)}">${escapeHtml(asset.name)}</a>`;
    } else {
        body = htmlLink(destination, asset.name);
    }
    return asset.spoiler
        ? `<details><summary>Spoiler attachment</summary>${body}</details>`
        : `<div class="attachment">${body}</div>`;
}

function renderEmbed(embed: TranscriptEmbed, format: "text" | "html" | "markdown") {
    const { url, ...details } = embed;
    if (format === "text") return embedText(embed);

    if (format === "markdown") {
        // A linked title already points to the source, as in HTML.
        const lines = [
            details.title && markdownLink(httpUrl(url), details.title),
            markdownText(embedText({ ...details, title: undefined })),
            url && !details.title && markdownLink(httpUrl(url), "Source")
        ].filter(Boolean);
        return lines.join("  \n").split("\n").map(line => `> ${line}`).join("\n");
    }
    const heading = details.title ? `<strong>${htmlLink(httpUrl(url), details.title)}</strong>\n` : "";
    const text = escapeHtml(embedText({ ...details, title: undefined }));
    const source = url && !details.title ? `\n${htmlLink(httpUrl(url), "Source")}` : "";
    return `<div class="embed">${heading}${text}${source}</div>`;
}

function renderRecord(record: TranscriptRecord<ExportAsset>, layout: Layout, format: RenderFormat) {
    const html = format === "html";
    const markdown = format === "markdown";
    const escape = html ? escapeHtml : markdown ? escapeMarkdown : plainText;
    const { author } = record;
    // HTML articles keep line breaks visible, so whitespace between block elements would show as blank lines.
    const assetSeparator = markdown ? "\n\n" : html ? "" : "\n";
    const embedSeparator = html ? "" : "\n\n";
    const values: Record<MessageField, string> = {
        author: html ? `<strong>${escape(author.name)}</strong>` : escape(author.name),
        username: escape(author.username ?? author.name),
        display_name: escape(author.displayName ?? ""),
        nickname: escape(author.nickname ?? ""),
        guild_tag: escape(author.guildTag ?? ""),
        message: html ? escapeHtml(record.content) : markdown ? markdownText(record.content) : record.content,
        embeds: record.embeds.map(embed => renderEmbed(embed, format === "clipboard" ? "text" : format)).join(embedSeparator),
        images: record.attachments.filter(asset => asset.kind === "image").map(asset => renderAsset(asset, format)).join(assetSeparator),
        attachments: record.attachments.filter(asset => asset.kind !== "image").map(asset => renderAsset(asset, format)).join(assetSeparator),
        url: html ? htmlLink(record.url, record.url) : record.url,
        id: record.id
    };

    const { template } = layout;
    const rendered = renderTemplate(template.trim() ? template : DEFAULT_TEMPLATE, {
        values,
        dates: { time: { iso: record.timestamp, display: record.displayTimestamp } },
        formatTimestamp: layout.formatTimestamp,
        literal: html ? escapeHtml : markdown ? escapeInlineHtml : plainText,
        date: html ? text => htmlLink(record.url, text) : escape
    });

    // Each template line is its own block: a paragraph in Markdown, a <div> in HTML.
    if (markdown) return rendered.join("\n\n");
    if (html) return rendered.map(line => `<div>${line || "<br>"}</div>`).join("");
    return rendered.join("\n");
}

export async function copyTranscript(messages: readonly TranscriptMessage[], guildId: string, layout: Layout, textLimit: number, loadAsset: LoadAsset, signal: AbortSignal) {
    const assets = createAssetExporter({ mode: "clipboard", textLimit, embedAll: false }, loadAsset, signal);
    const output: string[] = [];
    for (const entry of messages) {
        const record = prepareRecord(entry, guildId, layout);
        const attachments: ExportAsset[] = [];
        for (const source of record.attachments) attachments.push(await assets.resolveAsset(source));
        output.push(renderRecord({ ...record, attachments }, layout, "clipboard"));
    }
    return output.join("\n\n");
}

function htmlDocument(articles: string[], header: string) {
    const heading = escapeHtml(header);
    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: file: 'self'; media-src data: file: 'self'; style-src 'unsafe-inline'; base-uri 'none'">
<title>${heading || DEFAULT_EXPORT_HEADER}</title>
<style>
:root { color-scheme: light dark }
body { max-width: 48rem; margin: 2rem auto; padding: 0 1rem; font: 1rem/1.5 system-ui, sans-serif; overflow-wrap: anywhere }
article { border-block-start: 1px solid GrayText; padding: 1rem 0; white-space: pre-wrap }
pre { white-space: pre-wrap; padding: .5rem; border: 1px solid GrayText }
img, video { display: block; max-width: 100%; max-height: 32rem; object-fit: contain; margin: .5rem 0 }
audio { display: block; max-width: 100%; margin: .5rem 0 }
.embed { border-inline-start: 3px solid GrayText; padding-inline-start: .75rem; margin: .5rem 0 }
</style>
</head>
<body>
${heading ? `<h1>${heading}</h1>` : ""}
${articles.join("\n")}
</body>
</html>`;
}

const FILE_EXTENSIONS: Record<FileFormat, string> = { html: "html", markdown: "md", json: "json" };

// Renders the export header or file name. Both are plain text: callers escape or clean the result.
function renderExportTemplate(template: string, { channel, layout }: ExportOptions, firstId: string, now: string) {
    const values: Record<ExportField, string> = {
        channel: channel.channelName || channel.channelId,
        "channel:id": channel.channelId,
        guild: channel.guildName || (channel.guildId === "@me" ? "Direct Messages" : channel.guildId),
        "guild:id": channel.guildId === "@me" ? "" : channel.guildId,
        id: firstId
    };
    return renderTemplate(template, {
        values,
        dates: { now: { iso: now, display: layout.formatTimestamp(now, "YYYY-MM-DD") } },
        formatTimestamp: layout.formatTimestamp,
        literal: plainText,
        date: plainText
    }).join(" ").trim();
}

function safeFileStem(name: string, fallback: string) {
    const cleaned = name.replace(/[<>:"/\\|?*\p{Cc}]/gu, "-").replace(/^[. ]+|[. ]+$/g, "")
        .replace(/\.(html|md|json|zip)$/i, "").replace(/[. ]+$/g, "");
    if (!cleaned) return fallback;
    const reserved = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i.test(cleaned);
    const bytes = strToU8(reserved ? `_${cleaned}` : cleaned);
    // Reserve space for the file extension and the suffix used for duplicate exports.
    return new TextDecoder().decode(bytes.subarray(0, 200)).replace(/[. �]+$/g, "") || fallback;
}

export async function exportTranscript(
    messages: readonly TranscriptMessage[],
    options: ExportOptions,
    loadAsset: LoadAsset,
    signal: AbortSignal
): Promise<ExportedTranscript> {
    const { channel, format, attachmentMode, layout } = options;
    const firstId = messages[0].message.id;
    const now = new Date().toISOString();
    const name = safeFileStem(renderExportTemplate(options.fileNameTemplate, options, firstId, now), `discord-messages-${firstId}`);
    const assets = createAssetExporter({ mode: attachmentMode, textLimit: options.textLimit, embedAll: format !== "markdown" }, loadAsset, signal);
    const records: TranscriptRecord<ExportAsset>[] = [];
    for (const message of messages) {
        signal.throwIfAborted();
        const record = prepareRecord(message, channel.guildId, layout);
        const attachments: ExportAsset[] = [];
        for (const source of record.attachments) attachments.push(await assets.resolveAsset(source));
        records.push({ ...record, attachments });
    }

    let output: string;
    if (format === "json") {
        output = JSON.stringify({
            version: 1,
            guildId: channel.guildId,
            channelId: channel.channelId,
            messages: records.map(record => ({
                ...record,
                formatted: renderRecord(record, layout, "text")
            }))
        }, null, 2);
    } else {
        const rendered = records.map(record => renderRecord(record, layout, format));
        const header = renderExportTemplate(options.headerTemplate, options, firstId, now);
        output = format === "html"
            ? htmlDocument(rendered.map(content => `<article>${content}</article>`), header)
            : [header && `# ${escapeMarkdown(header.replace(/\s+/g, " "))}`, ...rendered].filter(Boolean).join("\n\n");
    }

    const transcriptName = `${name}.${FILE_EXTENSIONS[format]}`;
    signal.throwIfAborted();
    const { unavailable } = assets;
    if (attachmentMode !== "files") return { name: transcriptName, bytes: strToU8(output), unavailable };

    const files = { [transcriptName]: strToU8(output), ...assets.files };
    return options.zip
        ? { name: `${name}.zip`, bytes: zipSync(files, { level: 0 }), unavailable }
        : { name, files, unavailable };
}
