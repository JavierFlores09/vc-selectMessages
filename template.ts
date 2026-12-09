/*
 * SelectMessages, a Vencord plugin
 * Copyright (c) 2026 JavierFlores09
 * SPDX-License-Identifier: MIT
 */

// Placeholders of the message template, besides <time> and <nl>. Renderers must provide every one.
export const MESSAGE_FIELDS = [
    "author", "username", "display_name", "nickname", "guild_tag", "message",
    "images", "attachments", "embeds", "url", "id"
] as const;

// Placeholders of the export header and file name, besides <now>.
export const EXPORT_FIELDS = ["channel", "guild", "channel:id", "guild:id", "id"] as const;

export type MessageField = typeof MESSAGE_FIELDS[number];
export type ExportField = typeof EXPORT_FIELDS[number];

export function placeholderList(names: readonly string[]) {
    return names.map(name => `<${name}>`).join(", ");
}

export interface TemplateDate {
    iso: string;
    // Shown when the placeholder has no format of its own.
    display: string;
}

export interface TemplateContext {
    values: Readonly<Record<string, string>>;
    // Date placeholders, written <name>, <name:format>, or <[name]> and <[name:format]> to add brackets.
    dates: Readonly<Record<string, TemplateDate>>;
    formatTimestamp(iso: string, pattern: string): string;
    // Escapes the template's own text, including unknown placeholders, which are kept as typed.
    literal(text: string): string;
    // Renders a formatted date, for example as a link.
    date(text: string): string;
}

const CLOSING_BRACKET: Record<string, string> = { "(": ")", "[": "]" };
const DATE_PLACEHOLDER = /^(?:\[(\w+)(?::(.*))?\]|(\w+)(?::(.*))?)$/;

function resolve(key: string, context: TemplateContext) {
    if (Object.hasOwn(context.values, key)) return context.values[key];
    const match = DATE_PLACEHOLDER.exec(key);
    if (!match) return;
    const [, bracketedName, bracketedPattern, plainName, plainPattern] = match;
    const name = bracketedName ?? plainName;
    if (!Object.hasOwn(context.dates, name)) return;
    const { iso, display } = context.dates[name];
    const pattern = (bracketedPattern ?? plainPattern)?.trim();
    const text = pattern ? context.formatTimestamp(iso, pattern) : display;
    return context.date(bracketedName ? `[${text}]` : text);
}

/**
 * Renders a template into lines. <nl> starts a new line.
 *
 * A placeholder with an empty value is removed together with brackets directly around it and the
 * spacing before it (or after it, at the start of a line), so "<username> (<nickname>)" becomes
 * "alice" when there is no nickname. A line whose placeholders are all empty and that has no other
 * text is left out.
 */
export function renderTemplate(template: string, context: TemplateContext): string[] {
    return template.replaceAll("<nl>", "\n").split(/\r?\n/).flatMap(line => {
        // Even indices are the template's text, odd indices are placeholders.
        const pieces = line.split(/(<[^<>]+>)/);
        const values = pieces.map((piece, index) => index % 2 ? resolve(piece.slice(1, -1), context) : undefined);
        let placeholders = 0;

        for (let index = 1; index < pieces.length; index += 2) {
            const value = values[index];
            if (value === undefined) continue;
            placeholders++;
            if (value) continue;

            let before = pieces[index - 1];
            let after = pieces[index + 1];
            const closing = CLOSING_BRACKET[before.at(-1) ?? ""];
            if (closing && after.startsWith(closing)) {
                before = before.slice(0, -1);
                after = after.slice(1);
            }
            if (/\s$/.test(before)) before = before.trimEnd();
            else after = after.trimStart();
            pieces[index - 1] = before;
            pieces[index + 1] = after;
        }

        const text = pieces.map((piece, index) => values[index] ?? context.literal(piece)).join("");
        return placeholders && !text.trim() ? [] : [text];
    });
}
