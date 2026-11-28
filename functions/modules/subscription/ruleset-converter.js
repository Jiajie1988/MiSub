/**
 * Clash .list 规则集 → sing-box source 规则集 的实时转换端点。
 *
 * 背景：模板里的远程规则集大多是 Clash 的 .list 文本（DOMAIN-SUFFIX,... 一行一条），
 * sing-box 的 remote rule-set（format: source）只认 JSON，直接把 .list 地址塞给
 * sing-box 会在启动初始化规则集时报 JSON 解析错误（invalid character 'D' ...）。
 * 本模块提供 /sb-ruleset?u=<base64url(源地址)> 端点：拉取 .list、转换成
 * sing-box 的 JSON 规则集后返回，sing-box 渲染器会把这类规则集地址改写到这里。
 */

// 仅允许转换规则文件常用的公共 CDN / 源码托管域名，避免端点被当成开放代理。
const ALLOWED_RULESET_HOSTS = new Set([
    'cdn.jsdelivr.net',
    'fastly.jsdelivr.net',
    'gcore.jsdelivr.net',
    'testingcf.jsdelivr.net',
    'raw.githubusercontent.com',
]);

export function isClashListRuleSetUrl(url) {
    try {
        const parsed = new URL(String(url || '').trim());
        return (
            (parsed.protocol === 'https:' || parsed.protocol === 'http:') &&
            parsed.pathname.toLowerCase().endsWith('.list')
        );
    } catch {
        return false;
    }
}

function base64UrlEncode(text) {
    const bytes = new TextEncoder().encode(text);
    let binary = '';
    bytes.forEach((byte) => {
        binary += String.fromCharCode(byte);
    });
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlDecode(value) {
    const normalized = String(value || '')
        .replace(/-/g, '+')
        .replace(/_/g, '/');
    const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
    return new TextDecoder().decode(bytes);
}

export function buildSingboxRuleSetProxyUrl(origin, sourceUrl) {
    if (!origin || !isClashListRuleSetUrl(sourceUrl)) return sourceUrl;
    return `${origin}/sb-ruleset?u=${base64UrlEncode(String(sourceUrl).trim())}`;
}

export function decodeRuleSetSource(encoded) {
    let raw;
    try {
        raw = base64UrlDecode(encoded);
    } catch {
        return null;
    }
    if (!isClashListRuleSetUrl(raw)) return null;
    try {
        const parsed = new URL(raw);
        if (!ALLOWED_RULESET_HOSTS.has(parsed.hostname.toLowerCase())) return null;
        return parsed.toString();
    } catch {
        return null;
    }
}

const FIELD_BY_TYPE = {
    DOMAIN: 'domain',
    'DOMAIN-SUFFIX': 'domain_suffix',
    'DOMAIN-KEYWORD': 'domain_keyword',
    'IP-CIDR': 'ip_cidr',
    'IP-CIDR6': 'ip_cidr',
    'PROCESS-NAME': 'process_name',
};

/**
 * 把 Clash .list 文本（也兼容 Providers YAML 的 payload 行）转换为
 * sing-box source 规则集对象。无法对应的类型（如 URL-REGEX）直接跳过。
 */
export function convertClashListToSingboxRuleSet(text) {
    const buckets = new Map();
    const push = (field, value) => {
        if (!value) return;
        if (!buckets.has(field)) buckets.set(field, new Set());
        buckets.get(field).add(value);
    };

    String(text || '')
        .split(/\r?\n/)
        .forEach((rawLine) => {
            let line = rawLine.trim();
            if (!line || line.startsWith('#') || line.startsWith('//')) return;
            if (line.startsWith('-')) line = line.slice(1).trim();
            if (
                (line.startsWith("'") && line.endsWith("'")) ||
                (line.startsWith('"') && line.endsWith('"'))
            ) {
                line = line.slice(1, -1).trim();
            }
            const parts = line.split(',');
            if (parts.length < 2) return;
            const type = parts[0].trim().toUpperCase();
            const value = parts[1].trim();
            const field = FIELD_BY_TYPE[type];
            if (!field || !value) return;
            push(field, value);
        });

    const rules = [];
    buckets.forEach((values, field) => {
        rules.push({ [field]: [...values] });
    });
    return { version: 1, rules };
}

export async function handleSingboxRuleSetRequest(context) {
    const { request } = context;
    const url = new URL(request.url);
    const sourceUrl = decodeRuleSetSource(url.searchParams.get('u'));
    if (!sourceUrl) {
        return new Response(JSON.stringify({ error: 'invalid ruleset source' }), {
            status: 400,
            headers: { 'Content-Type': 'application/json; charset=utf-8' },
        });
    }

    const cacheKey = new Request(url.toString(), { method: 'GET' });
    const cache = typeof caches !== 'undefined' ? caches.default : null;
    if (cache) {
        const cached = await cache.match(cacheKey);
        if (cached) return cached;
    }

    let upstream;
    try {
        upstream = await fetch(sourceUrl, {
            headers: { 'User-Agent': 'MiSub-RuleSet-Converter' },
            cf: { cacheTtl: 86400, cacheEverything: true },
        });
    } catch {
        upstream = null;
    }
    if (!upstream || !upstream.ok) {
        return new Response(JSON.stringify({ error: 'failed to fetch upstream ruleset' }), {
            status: 502,
            headers: { 'Content-Type': 'application/json; charset=utf-8' },
        });
    }

    const ruleSet = convertClashListToSingboxRuleSet(await upstream.text());
    const response = new Response(JSON.stringify(ruleSet), {
        headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'public, max-age=86400',
        },
    });

    if (cache) {
        const putPromise = cache.put(cacheKey, response.clone());
        if (typeof context.waitUntil === 'function') context.waitUntil(putPromise);
        else await putPromise;
    }
    return response;
}
