#!/usr/bin/env node
// Herdr の pane.agent_status_changed を Discord Webhook に送るプラグイン
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const pluginRoot = dirname(fileURLToPath(import.meta.url));
// 通知する状態（作業中やidleは送らない）
const NOTIFY_STATUSES = new Set(["done", "blocked"]);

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
    if (!testMode && !NOTIFY_STATUSES.has(status)) {
        return;
    }

    const payload = buildPayload({ event, context, status, testMode });

    if (dryRun) {
        console.log(JSON.stringify(payload, null, 2));
        return;
    }

    const webhookUrl = process.env.DISCORD_WEBHOOK_URL?.trim();
    if (!webhookUrl) {
        console.error("agent-discord-notify: DISCORD_WEBHOOK_URL is not set");
        return;
    }
    if (!/^https:\/\/(discord|discordapp)\.com\/api\/webhooks\//.test(webhookUrl)) {
        console.error("agent-discord-notify: DISCORD_WEBHOOK_URL does not look like a Discord webhook URL");
        return;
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
    }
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

function buildPayload({ event, context, status, testMode }) {
    const agent = testMode ? "Herdr test" : agentLabel(event, context);
    const emoji = status === "blocked" ? "⚠️" : "✅";
    const statusLabel = status === "blocked" ? "blocked（承認待ち）" : "done";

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
                title: `${emoji} ${agent} — ${statusLabel}`,
                color: status === "blocked" ? 0xff6b81 : 0x8affc1,
                fields,
                footer: { text: "Herdr" },
                timestamp: new Date().toISOString(),
            },
        ],
    };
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
