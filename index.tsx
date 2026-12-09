/*
 * SelectMessages, a Vencord plugin
 * Copyright (c) 2026 JavierFlores09
 * SPDX-License-Identifier: MIT
 */

import { ChatBarButton } from "@api/ChatButtons";
import ErrorBoundary from "@components/ErrorBoundary";
import { copyToClipboard } from "@utils/clipboard";
import { getCurrentChannel } from "@utils/discord";
import { Logger } from "@utils/Logger";
import definePlugin, { IconComponent } from "@utils/types";
import { Embed, Message } from "@vencord/discord-types";
import { ChannelStore, GuildStore, Menu, MessageStore, moment, React, ReactDOM, showToast, UserStore } from "@webpack/common";
import type { MouseEvent as ReactMouseEvent } from "react";

import { createSelectionStore, ExportJob, SelectionState } from "./selection";
import { ChoiceGroup, FormatChoices, formatOptions, migrateSettings, Native, settings } from "./settings";
import managedStyle from "./style.css?managed";
import { copyTranscript, EXPORT_FORMAT_OPTIONS, exportTranscript, FileFormat, includesEmbed, Layout, messageParts, TranscriptMessage } from "./transcript";

const embedClass = "vc-select-messages-embed";
const logger = new Logger("SelectMessages");

function handleShortcut(event: KeyboardEvent) {
    const current = selection.get();
    if (event.defaultPrevented) return;
    const escape = event.key === "Escape" && !!current;
    const clipboardKey = (event.ctrlKey || event.metaKey) && !event.altKey && (event.code === "KeyC" || event.key.toLowerCase() === "c");
    const exportKey = clipboardKey && event.shiftKey;
    const copy = clipboardKey && !event.shiftKey && !!current?.messages.size;
    if ((!escape && !copy && !exportKey) || document.querySelector('[aria-modal="true"], [role="menu"], .vc-select-messages-format-options:popover-open')) return;
    const channel = !current && exportKey ? getCurrentChannel() : undefined;
    if (!current && (!channel || channel.isForumLikeChannel() || channel.isCategory() || channel.isDirectory())) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.repeat) return;

    if (!current) selection.start(channel!.id);
    else if (copy || exportKey) void runExport(copy ? "text" : settings.store.lastExportFormat);
    else selection.clearOrEnd();
}

function makeEntry(message: Message, previous?: TranscriptMessage): TranscriptMessage {
    const row = document.getElementById(rowPrefix(message.channel_id) + message.id);
    const links = row?.querySelectorAll<HTMLAnchorElement>('[id^="message-content-"] a[href]');
    return {
        message,
        visibleLinks: links ? new Set([...links].filter(link => link.checkVisibility()).map(link => link.href)) : previous?.visibleLinks ?? new Set(),
        embedOverrides: previous?.embedOverrides ?? new Map()
    };
}

const selection = createSelectionStore(makeEntry);

function rowPrefix(channelId: string) {
    return `chat-messages-${channelId}-`;
}

function embedMarker(id: string) {
    return `${embedClass}-${id}`;
}

// Finds the embed card that was clicked inside a message row.
function findEmbed(message: Message, target: Element, row: Element) {
    const card = target.closest(`.${embedClass}`);
    if (!card || !row.contains(card)) return;
    for (const part of messageParts(message)) {
        const embed = part.embeds?.find(embed => card.classList.contains(embedMarker(embed.id)));
        if (embed) return { part, embed };
    }
}

function handleRowClick(event: ReactMouseEvent<HTMLDivElement>, channelId: string) {
    const current = selection.get();
    const { target } = event;
    if (current?.channelId !== channelId || event.button !== 0 || !(target instanceof Element)) return;
    if (target.closest("input, textarea, select, [contenteditable=true]")) return;

    const prefix = rowPrefix(current.channelId);
    const row = target.closest(`[id^="${CSS.escape(prefix)}"]`);
    if (!row || !event.currentTarget.contains(row)) return;
    const message = MessageStore.getMessage(current.channelId, row.id.slice(prefix.length));
    if (!message) return;

    // Links, images, and Discord's message actions share the row. Capture the click before they handle it.
    event.preventDefault();
    event.stopPropagation();
    const additive = event.ctrlKey || event.metaKey;
    const hit = additive && !event.shiftKey ? findEmbed(message, target, row) : undefined;
    if (hit) selection.toggleEmbed(message, hit.part, hit.embed);
    else if (event.shiftKey) selection.extendTo(message, additive, MessageStore.getMessages(channelId)._array);
    else selection.toggle(message, additive);
}

function rowStyles({ channelId, messages }: SelectionState) {
    const prefix = rowPrefix(channelId);
    const rows = `[id^="${CSS.escape(prefix)}"]`;
    const selected = [...messages.keys()].map(id => `#${CSS.escape(prefix + id)}`).join(", ");
    const embeds = [...messages.values()].flatMap(entry => messageParts(entry.message).flatMap(part =>
        (part.embeds ?? []).filter(embed => includesEmbed(entry, part, embed)).map(embed => {
            const row = `#${CSS.escape(prefix + entry.message.id)}`;
            const card = `.${CSS.escape(embedMarker(embed.id))}`;
            return `${row} ${card}:not(${card} ${card})`;
        })
    )).join(", ");
    return `
        ${rows}, ${rows} :where(*) { cursor: pointer; user-select: none; }
        ${rows}:hover { box-shadow: inset 3px 0 var(--brand-500, #5865f2); }
        ${selected ? `
            ${selected} {
                outline: 2px solid var(--brand-500, #5865f2);
                outline-offset: -2px;
                border-radius: 4px;
                background-color: color-mix(in srgb, var(--brand-500, #5865f2) 12%, transparent);
            }
        ` : ""}
        ${embeds ? `
            ${embeds} { outline: 2px dashed var(--brand-500, #5865f2); outline-offset: -2px; }
        ` : ""}
    `;
}

function transcriptSettings() {
    const { template, timestampPattern, inlineTextLimit } = settings.store;
    const layout: Layout = {
        template,
        formatTimestamp(iso: string, pattern = timestampPattern) {
            return !pattern.trim() || /^iso(?:[ -]?8601)?(?: format)?$/i.test(pattern.trim())
                ? iso : moment(iso).format(pattern);
        }
    };
    return { layout, textLimit: Math.max(0, inlineTextLimit) * 1024 };
}

function channelDetails(channelId: string) {
    const channel = ChannelStore.getChannel(channelId);
    const guildId = channel?.guild_id || "@me";
    const channelName = channel?.name || channel?.recipients?.map(id => {
        const user = UserStore.getUser(id);
        return user?.globalName || user?.username;
    }).filter(Boolean).join(", ");
    const guildName = channel?.guild_id ? GuildStore.getGuild(guildId)?.name : undefined;
    return { guildId, channelId, channelName, guildName };
}

// Each returns the message to show when done, or null when the save dialog was cancelled.
async function copyJob(job: ExportJob) {
    const { layout, textLimit } = transcriptSettings();
    const { guildId } = channelDetails(job.channelId);
    const transcript = await copyTranscript(job.messages, guildId, layout, textLimit, Native.fetchAsset, job.signal);
    job.signal.throwIfAborted();
    await copyToClipboard(transcript);
    return `Copied ${job.messages.length} message(s).`;
}

async function saveJob(job: ExportJob, format: FileFormat) {
    const { layout, textLimit } = transcriptSettings();
    const { attachments, output } = formatOptions(format);
    const exported = await exportTranscript(job.messages, {
        channel: channelDetails(job.channelId),
        format,
        attachmentMode: attachments,
        zip: output === "zip",
        textLimit,
        layout,
        headerTemplate: settings.store.exportHeader,
        fileNameTemplate: settings.store.exportFileName
    }, Native.fetchAsset, job.signal);
    const savedPath = "files" in exported
        ? await Native.saveExportFolder(exported.name, exported.files)
        : await Native.saveExportFile(exported.name, exported.bytes);
    if (!savedPath) return null;
    const status = `Saved ${savedPath.split(/[/\\]/).at(-1)}.`;
    const { unavailable } = exported;
    return unavailable ? `${status} ${unavailable} unavailable attachment(s) included as links.` : status;
}

async function runExport(format: FileFormat | "text") {
    const job = selection.beginExport(format);
    if (!job) return;
    try {
        const result = format === "text" ? await copyJob(job) : await saveJob(job, format);
        if (job.signal.aborted) return;
        if (result === null) return selection.abandonExport(job);
        showToast({ text: result });
        selection.finishExport(job);
    } catch {
        if (job.signal.aborted) return;
        selection.abandonExport(job);
        showToast({ text: format === "text" ? "Could not copy the selected messages." : "Could not export the selected messages.", variant: "critical" });
    }
}

const ATTACHMENT_SUMMARY = { embed: "embedded", links: "links" };

function exportSummary(format: FileFormat) {
    const { attachments, output } = formatOptions(format);
    const label = EXPORT_FORMAT_OPTIONS.find(option => option.value === format)?.label ?? "HTML";
    return `${label} · ${attachments === "files" ? output === "zip" ? "ZIP" : "folder" : ATTACHMENT_SUMMARY[attachments]}`;
}

function ExportOptionsPicker({ format, summary, disabled }: { format: FileFormat; summary: string; disabled: boolean; }) {
    const menuId = React.useId();
    return (
        <>
            <button
                type="button"
                className="vc-select-messages-format"
                aria-label={`Export options, ${summary}`}
                popoverTarget={menuId}
                disabled={disabled}
            >
                {summary}
            </button>
            <div id={menuId} className="vc-select-messages-format-options" popover="auto" aria-label="Export options">
                <ChoiceGroup label="Format" value={format} options={EXPORT_FORMAT_OPTIONS} onChange={value => { settings.store.lastExportFormat = value; }} />
                <FormatChoices format={format} />
            </div>
        </>
    );
}

function SelectionToolbar({ channelId }: { channelId: string; }) {
    const current = React.useSyncExternalStore(selection.subscribe, () => {
        const state = selection.get();
        return state?.channelId === channelId ? state : undefined;
    });
    const { lastExportFormat } = settings.use(["lastExportFormat", "exportOptions"]);
    if (!current) return null;
    const count = current.messages.size;
    const busy = current.status === "exporting";
    const summary = exportSummary(lastExportFormat);
    const exportLabel = `Export ${summary}`;
    return ReactDOM.createPortal(
        <div className="vc-select-messages-toolbar" role="region" aria-label="Message selection">
            <style>{rowStyles(current)}</style>
            <span role="status" title="Ctrl-click an embed to include or exclude it">
                {busy ? "Preparing…" : count ? `${count} selected` : "Click a message to select it"}
            </span>
            <button
                type="button"
                className="vc-select-messages-primary"
                disabled={!count || busy}
                title="Ctrl+C"
                onClick={() => void runExport("text")}
            >
                Copy messages
            </button>
            <div className="vc-select-messages-export">
                <button
                    type="button"
                    className="vc-select-messages-export-action"
                    aria-label={exportLabel}
                    disabled={!count || busy}
                    title={`${exportLabel} (Ctrl+Shift+C)`}
                    onClick={() => void runExport(lastExportFormat)}
                >
                    Export
                </button>
                <ExportOptionsPicker format={lastExportFormat} summary={summary} disabled={busy} />
            </div>
            <button type="button" onClick={selection.end}>Cancel</button>
        </div>,
        document.body
    );
}

const SelectionIcon: IconComponent = ({ width = 20, height = 20, className }) => (
    <svg width={width} height={height} className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
        <rect x="3" y="3" width="18" height="18" rx="4" />
        <path d="m7 12 3 3 7-7" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
);

export default definePlugin({
    name: "SelectMessages",
    dependencies: ["UserSettingsAPI"],
    description: "Select several messages to copy a transcript or export it with its attachments.",
    authors: [{ name: "JavierFlores09", id: 1006728015176274000n }],
    settings,
    managedStyle,
    patches: [
        {
            find: 'id:"messagesNavigationDescription"',
            replacement: {
                match: /(`group-spacing-\$\{\i\}`\),)children:\[(?=.{0,150}?channel:(\i),scrollManager:)/,
                replace: "$1onClickCapture:event=>$self.onMessageListClick(event,$2.id),children:[$self.renderSelectionToolbar({channelId:$2.id}),"
            }
        },
        {
            find: "MessageAccessories.renderEmbeds",
            replacement: {
                match: /(\{embed:(\i),obscureReason:.{0,600}?,embedIndex:\i,shouldAgeVerify:.{0,60}?,\.\.\.(\i))(?=\}\))/,
                replace: "$1,className:$self.markEmbed($2,$3?.className)"
            }
        }
    ],
    renderSelectionToolbar: ErrorBoundary.wrap(SelectionToolbar, { noop: true }),
    onMessageListClick(event: ReactMouseEvent<HTMLDivElement>, channelId: string) {
        try {
            handleRowClick(event, channelId);
        } catch (error) {
            logger.error("Failed to select message", error);
        }
    },
    markEmbed(embed: Embed, className?: string) {
        return [className, embedClass, embedMarker(embed.id)].filter(Boolean).join(" ");
    },
    chatBarButton: {
        icon: SelectionIcon,
        render: ({ channel, isAnyChat }) => {
            const active = React.useSyncExternalStore(selection.subscribe, () => !!channel && selection.get()?.channelId === channel.id);
            if (!isAnyChat || !channel) return null;
            return (
                <ChatBarButton
                    tooltip={active ? "Exit message selection" : "Select messages (Ctrl+Shift+C)"}
                    buttonProps={{ "aria-pressed": active }}
                    onClick={() => active ? selection.end() : selection.start(channel.id)}
                >
                    <SelectionIcon />
                </ChatBarButton>
            );
        }
    },
    contextMenus: {
        message(children, { message }: { message?: Message; }) {
            if (!message?.id || !message.channel_id) return;
            const state = selection.get();
            const inChannel = state?.channelId === message.channel_id;
            const selected = inChannel && state.messages.has(message.id);
            children.push(
                <Menu.MenuItem
                    id="vc-select-messages"
                    label={selected ? "Deselect message" : inChannel ? "Select message" : "Select messages"}
                    disabled={inChannel && state.status === "exporting"}
                    action={() => {
                        if (selection.get()?.channelId === message.channel_id) selection.toggle(message, true);
                        else selection.start(message.channel_id, message);
                    }}
                />
            );
        }
    },
    flux: {
        CHANNEL_SELECT({ channelId }) {
            const state = selection.get();
            if (state && channelId !== state.channelId) selection.end();
        }
    },
    start() {
        migrateSettings();
        window.addEventListener("keydown", handleShortcut, true);
    },
    stop() {
        window.removeEventListener("keydown", handleShortcut, true);
        selection.end();
    }
});
