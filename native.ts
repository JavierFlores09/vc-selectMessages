/*
 * SelectMessages, a Vencord plugin
 * Copyright (c) 2026 JavierFlores09
 * SPDX-License-Identifier: MIT
 */

import { NativeSettings } from "@main/settings";
import { app, BrowserWindow, dialog, IpcMainInvokeEvent, OpenDialogOptions, SaveDialogOptions } from "electron";
import { mkdir, open, rm, unlink, writeFile } from "fs/promises";
import { basename, dirname, extname, isAbsolute, join } from "path";

const CDN_HOSTS = new Set([
    "cdn.discordapp.com",
    "media.discordapp.net",
    "images-ext-1.discordapp.net",
    "images-ext-2.discordapp.net"
]);
const MAX_FILE_BYTES = 32 * 1024 * 1024;
const MAX_EXPORT_BYTES = 192 * 1024 * 1024;
const EXPORT_EXTENSIONS = new Set([".html", ".json", ".md", ".zip"]);
const UNSAFE_NAME = /[<>:"/\\|?*\p{Cc}]|^\.|[. ]$/u;

function exportFolder(): string {
    return NativeSettings.store.plugins.SelectMessages?.exportFolder ?? "";
}

function dialogWindow(event: IpcMainInvokeEvent) {
    return BrowserWindow.fromWebContents(event.sender);
}

function showOpenDialog(event: IpcMainInvokeEvent, options: OpenDialogOptions) {
    const window = dialogWindow(event);
    return window ? dialog.showOpenDialog(window, options) : dialog.showOpenDialog(options);
}

async function showSaveDialog(event: IpcMainInvokeEvent, options: SaveDialogOptions) {
    const window = dialogWindow(event);
    const { canceled, filePath } = window ? await dialog.showSaveDialog(window, options) : await dialog.showSaveDialog(options);
    return canceled || !filePath ? null : filePath;
}

function exportBytes(value: unknown) {
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    throw new Error("Invalid transcript export");
}

function checkSize(files: Uint8Array[]) {
    if (files.reduce((total, bytes) => total + bytes.byteLength, 0) > MAX_EXPORT_BYTES) throw new Error("Transcript export is too large");
}

// Tries "name", "name (2)", ... and calls create until it does not report an existing path.
async function createUnique<T>(folder: string, stem: string, extension: string, create: (path: string) => Promise<T | null>) {
    for (let index = 1; ; index++) {
        const path = join(folder, index === 1 ? stem + extension : `${stem} (${index})${extension}`);
        const result = await create(path);
        if (result !== null) return result;
    }
}

function ifCreated<T>(promise: Promise<T>) {
    return promise.catch(error => {
        if (error.code === "EEXIST") return null;
        throw error;
    });
}

export function getExportFolder(_: IpcMainInvokeEvent) {
    return exportFolder();
}

export async function chooseExportFolder(event: IpcMainInvokeEvent) {
    const { canceled, filePaths } = await showOpenDialog(event, {
        title: "Select a default export folder",
        defaultPath: exportFolder() || undefined,
        properties: ["openDirectory", "createDirectory"]
    });
    if (canceled || !filePaths[0]) return exportFolder();
    const plugin = NativeSettings.store.plugins.SelectMessages ??= {};
    return (plugin.exportFolder = filePaths[0]);
}

export function clearExportFolder(_: IpcMainInvokeEvent) {
    const plugin = NativeSettings.store.plugins.SelectMessages;
    if (plugin) plugin.exportFolder = "";
    return "";
}

// Saves to the default export folder, or asks where to save. Returns null when cancelled.
export async function saveExportFile(event: IpcMainInvokeEvent, fileName: string, data: unknown) {
    const bytes = exportBytes(data);
    const extension = typeof fileName === "string" ? extname(fileName) : "";
    if (UNSAFE_NAME.test(fileName) || !EXPORT_EXTENSIONS.has(extension)) throw new Error("Invalid transcript file name");
    checkSize([bytes]);

    const folder = exportFolder();
    if (!folder) {
        const path = await showSaveDialog(event, {
            title: "Save transcript",
            defaultPath: join(app.getPath("downloads"), fileName),
            filters: [{ name: extension.slice(1).toUpperCase(), extensions: [extension.slice(1)] }]
        });
        if (path) await writeFile(path, bytes);
        return path;
    }

    if (!isAbsolute(folder)) throw new Error("Invalid export folder");
    return createUnique(folder, fileName.slice(0, -extension.length), extension, async path => {
        const handle = await ifCreated(open(path, "wx"));
        if (!handle) return null;
        try {
            try {
                await handle.writeFile(bytes);
            } finally {
                await handle.close();
            }
        } catch (error) {
            await unlink(path).catch(() => { });
            throw error;
        }
        return path;
    });
}

// Creates a new folder in the default export folder, or asks where to create it, and writes files relative to it.
export async function saveExportFolder(event: IpcMainInvokeEvent, folderName: string, files: Record<string, unknown>) {
    if (typeof folderName !== "string" || UNSAFE_NAME.test(folderName)) throw new Error("Invalid transcript folder name");
    const entries = Object.entries(files).map(([path, data]) => {
        const segments = path.split("/");
        if (segments.length > 2 || segments.some(segment => UNSAFE_NAME.test(segment) || !segment)) throw new Error("Invalid transcript file path");
        return [segments, exportBytes(data)] as const;
    });
    checkSize(entries.map(([, bytes]) => bytes));

    let parent = exportFolder();
    let name = folderName;
    if (!parent) {
        const path = await showSaveDialog(event, {
            title: "Save transcript folder",
            buttonLabel: "Save folder",
            defaultPath: join(app.getPath("downloads"), folderName),
            properties: ["createDirectory"]
        });
        if (!path) return null;
        parent = dirname(path);
        name = basename(path);
    } else if (!isAbsolute(parent)) {
        throw new Error("Invalid export folder");
    }

    const folder = await createUnique(parent, name, "", path => ifCreated(mkdir(path)).then(created => created === null ? null : path));
    try {
        for (const [segments, bytes] of entries) {
            if (segments.length > 1) await mkdir(join(folder, segments[0]), { recursive: true });
            await writeFile(join(folder, ...segments), bytes, { flag: "wx" });
        }
    } catch (error) {
        await rm(folder, { recursive: true, force: true }).catch(() => { });
        throw error;
    }
    return folder;
}

export async function fetchAsset(_: IpcMainInvokeEvent, url: string, remainingBytes: number) {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" || !CDN_HOSTS.has(parsed.hostname) || parsed.port || parsed.username || parsed.password) return null;
    if (!Number.isFinite(remainingBytes) || remainingBytes <= 0) return null;

    const limit = Math.min(remainingBytes, MAX_FILE_BYTES);
    const response = await fetch(parsed, { redirect: "error", signal: AbortSignal.timeout(15000) });
    const mimeType = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() || "application/octet-stream";
    if (!response.ok || !response.body || Number(response.headers.get("content-length")) > limit) {
        await response.body?.cancel();
        return null;
    }

    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let length = 0;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            length += value.byteLength;
            if (length > limit) {
                await reader.cancel();
                return null;
            }
            chunks.push(value);
        }
    } finally {
        reader.releaseLock();
    }

    return { mimeType, bytes: Buffer.concat(chunks, length) };
}
