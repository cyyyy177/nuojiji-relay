// Durable Object SQLite 通用 KV（Workers）。
//
// 背景：Workers KV 免费版每日写入只有 1000 次，中继的 outbox / 主动注册 /
// 订阅 / 朋友圈 / 任务全挤在同一个 KV namespace，额度吃穿后写失败 → 500 →
// 「推送弹了、点进去没消息」，且生成已扣费。DO SQLite 免费版可用、强一致、
// 不吃 KV 写入额度，迁到这里治本。
//
// 接口对齐 Workers KV 用到的子集：get(key,{type:'json'}?) / put(key,value,{expirationTtl}?) /
// delete(key) / list({prefix,cursor}) → {keys:[{name}], list_complete}
//
// 迁移策略（不丢数据）：写只进 DO；读 DO 未命中时回退读旧 KV（读额度 10 万/天，
// 绰绰有余），命中就回填 DO（按 key 前缀推断 TTL），之后不再摸 KV。
// 删同时删 DO + 旧 KV（KV 删 best-effort，失败不抛，免得 ack 被删除额度卡死）。

export class RelayStore {
    constructor(state) {
        this.sql = state.storage.sql;
        this.sql.exec(
            'CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires_at INTEGER NOT NULL DEFAULT 0)'
        );
    }

    _get(key) {
        const rows = this.sql.exec('SELECT value, expires_at FROM kv WHERE key = ?', key).toArray();
        if (!rows.length) return null;
        const row = rows[0];
        if (row.expires_at && Date.now() > row.expires_at) {
            this.sql.exec('DELETE FROM kv WHERE key = ?', key);
            return null;
        }
        return row.value;
    }

    _put(key, value, expirationTtl) {
        const ttl = Number(expirationTtl);
        const expiresAt = Number.isFinite(ttl) && ttl > 0 ? Date.now() + ttl * 1000 : 0;
        this.sql.exec(
            'INSERT INTO kv (key, value, expires_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at',
            key, String(value), expiresAt
        );
    }

    _list(prefix) {
        const now = Date.now();
        this.sql.exec('DELETE FROM kv WHERE expires_at > 0 AND expires_at <= ?', now);
        // LIKE 前缀匹配：转义 % _ \ 后加 %
        const pattern = String(prefix || '').replace(/[\\%_]/g, (ch) => '\\' + ch) + '%';
        const rows = this.sql.exec(
            "SELECT key FROM kv WHERE key LIKE ? ESCAPE '\\' ORDER BY key LIMIT 1000", pattern
        ).toArray();
        return rows.map((r) => r.key);
    }

    async fetch(request) {
        const url = new URL(request.url);
        let body = {};
        try { body = await request.json(); } catch { body = {}; }
        try {
            switch (url.pathname) {
                case '/get':
                    return Response.json({ value: this._get(String(body.key)) });
                case '/put':
                    this._put(String(body.key), body.value, body.expirationTtl);
                    return Response.json({ ok: true });
                case '/delete':
                    this.sql.exec('DELETE FROM kv WHERE key = ?', String(body.key));
                    return Response.json({ ok: true });
                case '/list':
                    return Response.json({ keys: this._list(body.prefix) });
                default:
                    return Response.json({ error: 'not found' }, { status: 404 });
            }
        } catch (e) {
            return Response.json({ error: String(e?.message || e) }, { status: 500 });
        }
    }
}

// 旧 KV 数据回填 DO 时推断 TTL（秒）；0 = 不过期（配置类）。
function inferTtlSec(key, value) {
    if (key.startsWith('o:') || key.startsWith('idx:') || key.startsWith('r:')) return 6 * 3600;
    if (key.startsWith('s:') || key.startsWith('av:')) return 60 * 24 * 3600;
    if (key.startsWith('pause:')) {
        const until = Number(value);
        const remain = Math.ceil((until - Date.now()) / 1000);
        return remain > 60 ? remain : 60;
    }
    if (key === 'tick:lock') return 300;
    return 0;
}

export class DoKvStore {
    constructor(env) {
        this.kind = 'do-sqlite';
        this.stub = env.RELAY_STORE.get(env.RELAY_STORE.idFromName('main'));
        this.legacyKv = (env.OUTBOX && typeof env.OUTBOX.get === 'function') ? env.OUTBOX : null;
    }

    async _call(path, body) {
        const res = await this.stub.fetch(`https://relay-store${path}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || `relay store ${path} ${res.status}`);
        return data;
    }

    async get(key, opts) {
        const { value } = await this._call('/get', { key });
        let raw = value;
        if (raw == null && this.legacyKv) {
            // 迁移回退：旧 KV 里还有（主动注册/订阅/头像/配置），读出来回填 DO
            try { raw = await this.legacyKv.get(key); } catch { raw = null; }
            if (raw != null) {
                const ttl = inferTtlSec(key, raw);
                await this._call('/put', { key, value: raw, expirationTtl: ttl || undefined }).catch(() => {});
            }
        }
        if (raw == null) return null;
        if (opts?.type === 'json') {
            try { return JSON.parse(raw); } catch { return null; }
        }
        return raw;
    }

    async put(key, value, opts) {
        await this._call('/put', { key, value: String(value), expirationTtl: opts?.expirationTtl });
    }

    async delete(key) {
        await this._call('/delete', { key });
        if (this.legacyKv) {
            // 防旧 KV 残留被回退读复活；best-effort，删除额度满了也不卡 ack
            try { await this.legacyKv.delete(key); } catch { /* ignore */ }
        }
    }

    async list(opts = {}) {
        const prefix = opts?.prefix || '';
        const { keys } = await this._call('/list', { prefix });
        const names = new Set(keys || []);
        if (this.legacyKv && typeof this.legacyKv.list === 'function') {
            try {
                let cursor;
                do {
                    const res = await this.legacyKv.list({ prefix, cursor });
                    for (const k of res.keys || []) names.add(k.name);
                    cursor = res.list_complete ? null : res.cursor;
                } while (cursor);
            } catch { /* 旧 KV list 失败只用 DO 的 */ }
        }
        return { keys: [...names].sort().map((name) => ({ name })), list_complete: true };
    }
}

export function hasDoStore(env) {
    return !!(env && env.RELAY_STORE && typeof env.RELAY_STORE.idFromName === 'function');
}
