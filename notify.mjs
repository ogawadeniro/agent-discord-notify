#!/usr/bin/env node
// Herdr の pane.agent_status_changed を Discord Webhook に送るプラグイン
import {
    existsSync,
    mkdirSync,
    readFileSync,
    renameSync,
    writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const pluginRoot = dirname(fileURLToPath(import.meta.url));

// done/blocked に加えて、working -> idle も「完了」として通知する
const NOTIFY_ALWAYS = new Set(["done", "blocked"]);
const IDLE_AFTER = "working";
// done と idle が連続した時の二重通知を防ぐ
const DEDUPE_MS = 10000;

loadDotEnv();

const args = new Set(process.argv.slice(2));
const dryRun = args.has("--dry-run");
const testMode = args.has("--test");

main().catch((error) => {
    // 通知の失敗で Herdr 側のイベント処理を止めない
    console.error(`agent-discord-notify: ${error?.stack ?? error}`);
    process.exit(0);
});

async function main() {
    const event = readJsonEnv("HERDR_PLUGIN_EVENT_JSON");
    const context = readJsonEnv("HERDR_PLUGIN_CONTEXT_JSON");

    let status = String(event?.data?.agent_status ?? "").toLowerCase();
    if (!status && testMode) {
        status = "done";
    }

    if (testMode) {
        const payload = buildPayload({ event, context, status, testMode: true });
        if (dryRun) {
            console.log(JSON.stringify(payload, null, 2));
            return;
        }
        await sendPayload(payload);
        return;
    }

    if (!status) {
        return;
    }

    const paneId = String(
        event?.data?.pane_id ?? context?.focused_pane_id ?? "unknown"
    );
    const state = loadState();
    const paneState = state[paneId] ?? {};
    const previous = paneState.status;

    let shouldNotify = false;
    if (NOTIFY_ALWAYS.has(status)) {
        shouldNotify = true;
    } else if (status === "idle" && previous === IDLE_AFTER) {
        shouldNotify = true;
    }

    // done と idle が短時間で連続した場合は片方だけ送る
    if (
        shouldNotify &&
        (status === "done" || status === "idle") &&
        Date.now() - (paneState.lastNotifyAt ?? 0) < DEDUPE_MS
    ) {
        shouldNotify = false;
    }

    debug(
        `pane=${paneId} status=${status} previous=${previous ?? "-"} notify=${shouldNotify}`
    );

    // 前回状態は通知の有無にかかわらず更新する
    state[paneId] = { ...paneState, status };

    if (!shouldNotify) {
        saveState(state);
        return;
    }

    const payload = buildPayload({ event, context, status, testMode: false });

    if (dryRun) {
        console.log(JSON.stringify(payload, null, 2));
        state[paneId].lastNotifyAt = Date.now();
        state[paneId].lastNotifyStatus = status;
        saveState(state);
        return;
    }

    const sent = await sendPayload(payload);
    if (sent) {
        state[paneId].lastNotifyAt = Date.now();
        state[paneId].lastNotifyStatus = status;
    }
    saveState(state);
}

// HERDR_PLUGIN_CONFIG_DIR/.env を優先し、開発用にプラグインディレクトリの .env も読む
function loadDotEnv() {
    const paths = [];
    if (process.env.HERDR_PLUGIN_CONFIG_DIR) {
        paths.push(join(process.env.HERDR_PLUGIN_CONFIG_DIR, ".env"));
    }
    paths.push(join(pluginRoot, ".env"));

    for (const path of [...new Set(paths)]) {
        if (!existsSync(path)) {
            continue;
        }
        for (const rawLine of readFileSync(path, "utf8").split(/\r?\n/)) {
            const line = rawLine.trim();
            if (!line || line.startsWith("#")) {
                continue;
            }
            const equals = line.indexOf("=");
            if (equals === -1) {
                continue;
            }
            const key = line.slice(0, equals).trim();
            if (!key || process.env[key] !== undefined) {
                continue;
            }
            process.env[key] = stripQuotes(line.slice(equals + 1).trim());
        }
    }
}

function stripQuotes(value) {
    if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
    ) {
        return value.slice(1, -1);
    }
    return value;
}

function readJsonEnv(name) {
    const raw = process.env[name];
    if (!raw) {
        return {};
    }
    try {
        return JSON.parse(raw);
    } catch (error) {
        console.error(`agent-discord-notify: invalid ${name}: ${error.message}`);
        return {};
    }
}

function stateDir() {
    if (process.env.HERDR_PLUGIN_STATE_DIR) {
        return process.env.HERDR_PLUGIN_STATE_DIR;
    }
    const base =
        process.env.XDG_STATE_HOME ||
        (process.env.HOME ? join(process.env.HOME, ".local", "state") : "/tmp");
    return join(base, "herdr-agent-discord-notify");
}

function statePath() {
    return join(stateDir(), "state.json");
}

function loadState() {
    try {
        return JSON.parse(readFileSync(statePath(), "utf8"));
    } catch {
        return {};
    }
}

function saveState(state) {
    const dir = stateDir();
    mkdirSync(dir, { recursive: true });
    const path = statePath();
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    renameSync(tmp, path);
}

function debug(message) {
    if (envFlag("HERDR_NOTIFY_DEBUG")) {
        console.error(`agent-discord-notify: ${message}`);
    }
}

function envFlag(name) {
    const raw = process.env[name];
    return raw !== undefined && !["0", "false", "no", "off"].includes(raw.trim().toLowerCase());
}

function buildPayload({ event, context, status, testMode }) {
    const agent = testMode ? "Herdr test" : agentLabel(event, context);
    const view = statusView(status);

    const workspace =
        context?.workspace_label ?? event?.data?.workspace_id ?? context?.workspace_id;
    const tab =
        namedTab(context?.tab_label) ?? context?.tab_id ?? event?.data?.tab_id;
    const cwd = context?.cwd ?? context?.foreground_cwd ?? event?.data?.cwd;

    const fields = [];
    if (workspace || tab) {
        fields.push({
            name: "Workspace",
            value: truncate([workspace, tab].filter(Boolean).join(" · "), 1024),
            inline: true,
        });
    }
    if (cwd) {
        fields.push({
            name: "Directory",
            value: truncate(cwd, 1024),
            inline: false,
        });
    }
    if (testMode) {
        fields.push({
            name: "Test",
            value: "Discord通知のテストです",
            inline: false,
        });
    }

    return {
        username: "Herdr",
        allowed_mentions: { parse: [] },
        embeds: [
            {
                title: `${view.emoji} ${agent} — ${view.label}`,
                color: view.color,
                fields,
                footer: { text: "Herdr" },
                timestamp: new Date().toISOString(),
            },
        ],
    };
}

function statusView(status) {
    switch (status) {
        case "blocked":
            return { emoji: "⚠️", label: "blocked（承認待ち）", color: 0xff6b81 };
        case "done":
            return { emoji: "✅", label: "done（完了）", color: 0x8affc1 };
        case "idle":
            return { emoji: "✅", label: "idle（完了）", color: 0x8affc1 };
        default:
            return { emoji: "ℹ️", label: status || "unknown", color: 0x7f9caa };
    }
}

async function sendPayload(payload) {
    const webhookUrl = process.env.DISCORD_WEBHOOK_URL?.trim();
    if (!webhookUrl) {
        console.error("agent-discord-notify: DISCORD_WEBHOOK_URL is not set");
        return false;
    }
    if (!/^https:\/\/(discord|discordapp)\.com\/api\/webhooks\//.test(webhookUrl)) {
        console.error("agent-discord-notify: DISCORD_WEBHOOK_URL does not look like a Discord webhook URL");
        return false;
    }

    const response = await fetch(webhookUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(5000),
    });

    if (!response.ok) {
        const body = await response.text().catch(() => "");
        console.error(`agent-discord-notify: Discord returned ${response.status} ${body}`);
        return false;
    }
    return true;
}

function agentLabel(event, context) {
    const raw =
        event?.data?.display_agent ??
        event?.data?.agent ??
        context?.focused_pane_agent ??
        context?.agent ??
        "agent";
    const text = String(raw).trim();
    return text || "agent";
}

function namedTab(label) {
    const text = String(label ?? "").trim();
    if (!text || /^\d+$/.test(text)) {
        return undefined;
    }
    return text;
}

function truncate(value, maxLength) {
    const text = String(value ?? "");
    return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text;
}
