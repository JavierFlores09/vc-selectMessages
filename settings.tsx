/*
 * SelectMessages, a Vencord plugin
 * Copyright (c) 2026 JavierFlores09
 * SPDX-License-Identifier: MIT
 */

import { definePluginSettings, Settings } from "@api/Settings";
import { Button } from "@components/Button";
import { OptionType, PluginNative, PluginSettingComponentProps } from "@utils/types";
import { showToast, TextArea, useEffect, useState } from "@webpack/common";

import { AttachmentMode } from "./assets";
import { EXPORT_FIELDS, MESSAGE_FIELDS, placeholderList } from "./template";
import { DEFAULT_EXPORT_FILE_NAME, DEFAULT_EXPORT_HEADER, DEFAULT_TEMPLATE, EXPORT_FORMAT_OPTIONS, FileFormat } from "./transcript";

export const Native = VencordNative.pluginHelpers.SelectMessages as PluginNative<typeof import("./native")>;

export type ExportOutput = "folder" | "zip";

export interface FormatExportOptions {
    attachments: AttachmentMode;
    output: ExportOutput;
}

export const ATTACHMENT_OPTIONS = [
    { label: "Save as files", value: "files" as const, hint: "Download attachments next to the transcript, linked by relative paths" },
    { label: "Embed in transcript", value: "embed" as const, hint: "One self-contained file. Markdown only embeds images and text" },
    { label: "Link to Discord", value: "links" as const, hint: "Keep Discord CDN links. Nothing is downloaded" }
];

export const OUTPUT_OPTIONS = [
    { label: "Folder", value: "folder" as const },
    { label: "ZIP", value: "zip" as const }
];

const EMPTY_PLACEHOLDER_HELP = "An empty placeholder is removed with the space before it and any brackets around it.";
const MESSAGE_TEMPLATE_HELP = `Placeholders: ${placeholderList(["time", "time:format", ...MESSAGE_FIELDS, "nl"])}. `
    + `<time:format> takes a Moment format or ISO 8601. ${EMPTY_PLACEHOLDER_HELP} Lines left empty are skipped.`;
const EXPORT_PLACEHOLDERS = placeholderList([...EXPORT_FIELDS, "now", "now:format"]);
const EXPORT_PLACEHOLDER_HELP = `<id> is the first selected message ID, and <now> defaults to YYYY-MM-DD. ${EMPTY_PLACEHOLDER_HELP}`;

const DEFAULT_FORMAT_OPTIONS: FormatExportOptions = { attachments: "files", output: "folder" };
const DEFAULT_TIMESTAMP_PATTERN = "YYYY-MM-DD HH:mm";
const PREVIOUS_DEFAULT_TEMPLATE = "<[time]> <username> <guild_tag>: <message><nl><images><nl><attachments><nl><embeds>";

export function migrateSettings() {
    const saved = Settings.plugins.SelectMessages;
    if (Object.hasOwn(saved, "format")) {
        const previous = EXPORT_FORMAT_OPTIONS.find(option => option.value === saved.format);
        if (previous && !Object.hasOwn(saved, "lastExportFormat")) settings.store.lastExportFormat = previous.value;
        delete saved.format;
    }

    if (Object.hasOwn(saved, "attachments")) {
        const previous: FormatExportOptions | undefined = saved.attachments === "zip" ? { attachments: "files", output: "zip" }
            : saved.attachments === "links" ? { attachments: "links", output: "folder" } : undefined;
        if (previous) settings.store.exportOptions = { html: previous, markdown: previous, json: previous };
        delete saved.attachments;
    }

    const { store } = settings;
    if (store.template !== PREVIOUS_DEFAULT_TEMPLATE) return;
    store.template = DEFAULT_TEMPLATE;
    if (store.timestampPattern === "") store.timestampPattern = DEFAULT_TIMESTAMP_PATTERN;
}

export function formatOptions(format: FileFormat): FormatExportOptions {
    return settings.store.exportOptions[format] ?? DEFAULT_FORMAT_OPTIONS;
}

export function setFormatOptions(format: FileFormat, changes: Partial<FormatExportOptions>) {
    // Stored settings are proxies, which cannot be cloned when saving, so copy them into plain objects.
    const next = Object.fromEntries(EXPORT_FORMAT_OPTIONS.map(({ value }) => [value, { ...formatOptions(value) }])) as Record<FileFormat, FormatExportOptions>;
    next[format] = { ...next[format], ...changes };
    settings.store.exportOptions = next;
}

interface ChoiceGroupProps<T extends string> {
    label: string;
    value: T;
    options: { label: string; value: T; hint?: string; }[];
    onChange(value: T): void;
}

export function ChoiceGroup<T extends string>({ label, value, options, onChange }: ChoiceGroupProps<T>) {
    return (
        <div className="vc-select-messages-choices" role="group" aria-label={label}>
            <span>{label}</span>
            <div>
                {options.map(option => (
                    <button
                        key={option.value}
                        type="button"
                        title={option.hint}
                        aria-pressed={option.value === value}
                        onClick={() => onChange(option.value)}
                    >
                        {option.label}
                    </button>
                ))}
            </div>
        </div>
    );
}

export function FormatChoices({ format }: { format: FileFormat; }) {
    const { attachments, output } = settings.use(["exportOptions"]).exportOptions[format] ?? DEFAULT_FORMAT_OPTIONS;
    return (
        <>
            <ChoiceGroup label="Attachments" value={attachments} options={ATTACHMENT_OPTIONS} onChange={value => setFormatOptions(format, { attachments: value })} />
            {attachments === "files" && (
                <ChoiceGroup label="Save as" value={output} options={OUTPUT_OPTIONS} onChange={value => setFormatOptions(format, { output: value })} />
            )}
        </>
    );
}

function ExportOptionsSetting() {
    return (
        <section className="vc-select-messages-template" aria-label="Export options">
            <div>Export options</div>
            <p>Each format remembers its own choice. You can also change it from the Export menu while selecting messages.</p>
            {EXPORT_FORMAT_OPTIONS.map(option => (
                <fieldset key={option.value} className="vc-select-messages-format-settings">
                    <legend>{option.label}</legend>
                    <FormatChoices format={option.value} />
                </fieldset>
            ))}
        </section>
    );
}

function MessageTemplateSetting({ setValue }: PluginSettingComponentProps) {
    const [template, setTemplate] = useState(settings.store.template);
    return (
        <section className="vc-select-messages-template">
            <label htmlFor="vc-select-messages-template">Message template</label>
            <TextArea
                id="vc-select-messages-template"
                rows={5}
                value={template}
                onChange={value => {
                    setTemplate(value);
                    setValue(value);
                }}
            />
            <p>{MESSAGE_TEMPLATE_HELP}</p>
        </section>
    );
}

function ExportFolderSetting() {
    const [folder, setFolder] = useState("");
    const [busy, setBusy] = useState(true);

    async function updateFolder(action: () => Promise<string>) {
        setBusy(true);
        try {
            setFolder(await action());
        } catch {
            showToast({ text: "Could not read or change the export folder.", variant: "critical" });
        } finally {
            setBusy(false);
        }
    }

    useEffect(() => { void updateFolder(Native.getExportFolder); }, []);

    return (
        <section className="vc-select-messages-template" aria-label="Default export folder">
            <div>Default export folder</div>
            <p>{folder || "Ask where to save every export."}</p>
            <div className="vc-select-messages-folder-actions">
                <Button disabled={busy} onClick={() => void updateFolder(Native.chooseExportFolder)}>Choose folder</Button>
                <Button disabled={busy || !folder} variant="secondary" onClick={() => void updateFolder(Native.clearExportFolder)}>Clear</Button>
            </div>
        </section>
    );
}

export const settings = definePluginSettings({
    lastExportFormat: {
        type: OptionType.CUSTOM,
        default: "html" as FileFormat
    },
    exportOptions: {
        type: OptionType.CUSTOM,
        default: {
            html: DEFAULT_FORMAT_OPTIONS,
            markdown: DEFAULT_FORMAT_OPTIONS,
            json: DEFAULT_FORMAT_OPTIONS
        } as Record<FileFormat, FormatExportOptions>
    },
    exportOptionsEditor: {
        type: OptionType.COMPONENT,
        component: ExportOptionsSetting
    },
    inlineTextLimit: {
        type: OptionType.NUMBER,
        displayName: "Inline text attachments up to (KB)",
        description: "Text attachments up to this size are also shown as code blocks in copied and exported transcripts. Set 0 to never inline them.",
        default: 64,
        isValid: (value: number) => value >= 0 || "Use 0 or a positive size."
    },
    exportFileName: {
        type: OptionType.STRING,
        displayName: "Export filename",
        description: `Use ${EXPORT_PLACEHOLDERS}. ${EXPORT_PLACEHOLDER_HELP} The extension is added automatically, and folder exports use it as the folder name.`,
        default: DEFAULT_EXPORT_FILE_NAME
    },
    exportHeader: {
        type: OptionType.STRING,
        displayName: "Export header",
        description: `Heading for HTML and Markdown. Use ${EXPORT_PLACEHOLDERS}. ${EXPORT_PLACEHOLDER_HELP} Leave blank to hide the heading.`,
        default: DEFAULT_EXPORT_HEADER
    },
    exportFolder: {
        type: OptionType.COMPONENT,
        component: ExportFolderSetting
    },
    timestampPattern: {
        type: OptionType.STRING,
        displayName: "Timestamp format",
        description: "Leave blank for ISO UTC. Custom Moment patterns use local time, for example YYYY-MM-DD HH:mm. A <time:format> placeholder can override this.",
        default: DEFAULT_TIMESTAMP_PATTERN
    },
    template: {
        type: OptionType.COMPONENT,
        default: DEFAULT_TEMPLATE,
        component: MessageTemplateSetting
    }
});
