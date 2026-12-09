/*
 * SelectMessages, a Vencord plugin
 * Copyright (c) 2026 JavierFlores09
 * SPDX-License-Identifier: MIT
 */

import type { Embed, Message } from "@vencord/discord-types";

import { FileFormat, includesEmbed, MessagePart, TranscriptMessage } from "./transcript";

interface SelectionBase {
    channelId: string;
    messages: ReadonlyMap<string, TranscriptMessage>;
    anchorId?: string;
}

interface Selecting extends SelectionBase {
    status: "selecting";
}

interface Exporting extends SelectionBase {
    status: "exporting";
    job: ExportJob;
    controller: AbortController;
}

export type SelectionState = Selecting | Exporting;

// A frozen copy of what is being copied or exported. The job object itself identifies the export.
export interface ExportJob {
    channelId: string;
    format: FileFormat | "text";
    messages: readonly TranscriptMessage[];
    signal: AbortSignal;
}

// Reads what Discord shows for a message. Passed in so this module stays independent of the DOM.
export type DescribeMessage = (message: Message, previous?: TranscriptMessage) => TranscriptMessage;

function bySnowflake({ message: a }: TranscriptMessage, { message: b }: TranscriptMessage) {
    return a.id.length - b.id.length || a.id.localeCompare(b.id);
}

export function createSelectionStore(describe: DescribeMessage) {
    let state: SelectionState | undefined;
    const listeners = new Set<() => void>();

    // The only place the state is written, so leaving an export always cancels it.
    // Aborting a finished export has no effect, so success and failure share this path.
    function commit(next?: SelectionState) {
        if (state?.status === "exporting" && next?.status !== "exporting") state.controller.abort();
        state = next;
        listeners.forEach(listener => listener());
    }

    // The selection can only change while it is not being exported.
    function editable(channelId: string) {
        return state?.status === "selecting" && state.channelId === channelId ? state : undefined;
    }

    function exporting(job: ExportJob) {
        return state?.status === "exporting" && state.job === job ? state : undefined;
    }

    return {
        get: () => state,

        subscribe(listener: () => void) {
            listeners.add(listener);
            return () => { listeners.delete(listener); };
        },

        start(channelId: string, first?: Message) {
            const messages = new Map<string, TranscriptMessage>();
            if (first) messages.set(first.id, describe(first));
            commit({ status: "selecting", channelId, messages, anchorId: first?.id });
        },

        end() {
            commit();
        },

        // Clears the selection, or exits when it is already empty. Also cancels an export in progress.
        clearOrEnd() {
            if (state?.messages.size) commit({ status: "selecting", channelId: state.channelId, messages: new Map() });
            else commit();
        },

        toggle(message: Message, additive: boolean) {
            const current = editable(message.channel_id);
            if (!current) return;
            const messages = additive ? new Map(current.messages) : new Map<string, TranscriptMessage>();
            if (!messages.delete(message.id)) messages.set(message.id, describe(message, current.messages.get(message.id)));
            commit({ ...current, messages, anchorId: message.id });
        },

        extendTo(message: Message, additive: boolean, loaded: readonly Message[]) {
            const current = editable(message.channel_id);
            if (!current) return;
            const from = current.anchorId ? loaded.findIndex(item => item.id === current.anchorId) : -1;
            const to = loaded.findIndex(item => item.id === message.id);
            const found = from >= 0 && to >= 0;
            const range = found ? loaded.slice(Math.min(from, to), Math.max(from, to) + 1) : [message];
            const messages = additive ? new Map(current.messages) : new Map<string, TranscriptMessage>();
            for (const item of range) messages.set(item.id, describe(item, current.messages.get(item.id)));
            commit({ ...current, messages, anchorId: found ? current.anchorId : message.id });
        },

        toggleEmbed(message: Message, part: MessagePart, embed: Embed) {
            const current = editable(message.channel_id);
            if (!current) return;
            const previous = current.messages.get(message.id);
            const entry = describe(message, previous);
            const embedOverrides = new Map(entry.embedOverrides).set(embed.id, !previous || !includesEmbed(entry, part, embed));
            const messages = new Map(current.messages).set(message.id, { ...entry, embedOverrides });
            commit({ ...current, messages, anchorId: message.id });
        },

        beginExport(format: ExportJob["format"]): ExportJob | undefined {
            if (state?.status !== "selecting" || !state.messages.size) return;
            const controller = new AbortController();
            const job: ExportJob = { channelId: state.channelId, format, messages: [...state.messages.values()].sort(bySnowflake), signal: controller.signal };
            commit({ ...state, status: "exporting", job, controller });
            return job;
        },

        // Ignored when the export was already cancelled or replaced.
        finishExport(job: ExportJob) {
            if (exporting(job)) commit();
        },

        // Returns to the selection the export started from, for example when the save dialog is cancelled.
        abandonExport(job: ExportJob) {
            const current = exporting(job);
            if (current) commit({ status: "selecting", channelId: current.channelId, messages: current.messages, anchorId: current.anchorId });
        }
    };
}
