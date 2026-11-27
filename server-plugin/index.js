import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const require = createRequire(import.meta.url);

let addon = null;
try {
    const addonPath = path.resolve(__dirname, 'st_server_addon.node');
    addon = require(addonPath);
    console.log(`[ST-Rust-Server] Read-Only Native Addon v${addon.getAddonVersion()} loaded successfully.`);
} catch (e) {
    console.warn('[ST-Rust-Server] Failed to load st_server_addon.node (Gear 1 Client Fallback active):', e);
}

export const info = {
    id: 'st-rust-accelerator',
    name: 'ST Rust Accelerator Server Plugin (Read-Only)',
    description: 'Read-Only Rust Native Addon v4 (rayon + mmap shallow character scanner & chat-tail-fast)',
};

/**
 * Validates and sanitizes file paths to prevent directory traversal attacks (CWE-22).
 *
 * @param {string} targetPath
 * @param {string[]} allowedExtensions
 * @returns {string}
 */
export function assertSafePath(targetPath, allowedExtensions = []) {
    if (!targetPath || typeof targetPath !== 'string') {
        throw new Error('Invalid path parameter: path must be a non-empty string');
    }

    if (targetPath.indexOf('\0') !== -1) {
        throw new Error('Security violation: Null byte detected in path');
    }

    const normalized = path.normalize(targetPath);

    if (normalized.split(/[\\/]+/).includes('..')) {
        throw new Error('Security violation: Directory traversal attempt detected');
    }

    if (allowedExtensions.length > 0) {
        const ext = path.extname(normalized).toLowerCase();
        if (!allowedExtensions.includes(ext)) {
            throw new Error(`Security violation: Invalid file extension "${ext}". Allowed: ${allowedExtensions.join(', ')}`);
        }
    }

    return path.resolve(normalized);
}

/**
 * Verifies childPath resolves strictly inside parentPath (matches SillyTavern util.js isPathUnderParent).
 *
 * @param {string} parentPath
 * @param {string} childPath
 * @returns {boolean}
 */
export function isPathUnderParent(parentPath, childPath) {
    if (!parentPath || !childPath || typeof parentPath !== 'string' || typeof childPath !== 'string') {
        return false;
    }
    const normalizedParent = path.resolve(path.normalize(parentPath));
    const normalizedChild = path.resolve(path.normalize(childPath));
    const relativePath = path.relative(normalizedParent, normalizedChild);
    return (
        relativePath !== '' &&
        relativePath !== '..' &&
        !relativePath.startsWith(`..${path.sep}`) &&
        !path.isAbsolute(relativePath)
    );
}

/**
 * Validates a single filename segment (no path separators, no traversal, optional required extension).
 *
 * @param {string} segment
 * @param {string|null} requiredExt
 * @returns {string}
 */
function validateSingleFileSegment(segment, requiredExt = null) {
    if (!segment || typeof segment !== 'string') {
        throw new Error('Security violation: Filename segment must be a non-empty string');
    }
    const trimmed = segment.trim();
    if (!trimmed || trimmed.includes('\0') || trimmed.includes('/') || trimmed.includes('\\') || trimmed === '.' || trimmed === '..' || trimmed.includes('..')) {
        throw new Error('Security violation: Illegal path characters in filename segment');
    }
    if (requiredExt && path.extname(trimmed).toLowerCase() !== requiredExt.toLowerCase()) {
        throw new Error(`Security violation: Expected extension "${requiredExt}"`);
    }
    return trimmed;
}

function clampInteger(raw, fallback, min, max) {
    const num = Number(raw);
    if (!Number.isFinite(num)) return fallback;
    return Math.min(max, Math.max(min, Math.trunc(num)));
}

/**
 * Initializes the Express server plugin with 100% Read-Only Native I/O routes.
 *
 * @param {import('express').Router|import('express').Application} app
 * @returns {Promise<void>}
 */
export async function init(app) {
    console.log('[ST-Rust-Server] Initializing ST Rust Accelerator v4 Server Plugin (100% Read-Only)...');

    const registerGet = (paths, handler) => {
        paths.forEach((p) => app.get(p, handler));
    };
    const registerPost = (paths, handler) => {
        paths.forEach((p) => app.post(p, handler));
    };

    // 1. Dual-Gear Auto-Detect status endpoint (G0 v4 protocolVersion = 2)
    registerGet(['/status', '/api/plugins/st-rust-accelerator/status'], (req, res) => {
        const charactersAllFast = Boolean(addon && typeof addon.scanCharactersShallowBatch === 'function');
        const chatTailFast = Boolean(addon && typeof addon.readChatTailFast === 'function');
        const rustReady = Boolean(addon && charactersAllFast && chatTailFast);

        if (!rustReady) {
            return res.json({
                status: 'warning',
                protocolVersion: 2,
                gear: 1,
                rust_ready: false,
                version: addon && typeof addon.getAddonVersion === 'function' ? addon.getAddonVersion() : '4.0.0',
                uptime: process.uptime(),
                readOnlyFastEndpoints: false,
                capabilities: {
                    charactersAllFast,
                    chatTailFast,
                },
                message: 'Addon not loaded',
            });
        }

        return res.json({
            status: 'ok',
            protocolVersion: 2,
            gear: 2,
            rust_ready: true,
            version: addon.getAddonVersion(),
            uptime: process.uptime(),
            readOnlyFastEndpoints: true,
            capabilities: {
                charactersAllFast,
                chatTailFast,
            },
        });
    });

    // 2. Read-Only parallel PNG shallow scanner (rayon + mmap, skips IDAT, matches ST toShallow)
    registerPost(['/characters-all-fast', '/api/plugins/st-rust-accelerator/characters-all-fast'], (req, res) => {
        try {
            if (!addon || typeof addon.scanCharactersShallowBatch !== 'function') {
                return res.status(503).json({ error: 'Rust Native Addon v4 is not available' });
            }

            const dirs = req && req.user && req.user.directories ? req.user.directories : null;
            if (!dirs || !dirs.characters || !dirs.chats) {
                return res.status(403).json({ error: 'Missing authenticated SillyTavern user directories' });
            }

            let safeCharsDir;
            let safeChatsDir;
            try {
                safeCharsDir = assertSafePath(dirs.characters);
                safeChatsDir = assertSafePath(dirs.chats);
            } catch (secErr) {
                return res.status(403).json({ error: secErr.message });
            }

            if (!fs.existsSync(safeCharsDir)) {
                return res.status(404).json({ error: 'Characters directory does not exist' });
            }

            const batch = addon.scanCharactersShallowBatch(safeCharsDir, safeChatsDir);
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            res.setHeader('X-ST-Rust-Gear', '2');
            res.setHeader('X-ST-Rust-Scan-Ms', String(Number(batch.durationMs || 0).toFixed(2)));
            res.setHeader('X-ST-Rust-Cache-Hits', String(batch.cacheHits ?? 0));
            return res.send(batch.jsonPayload);
        } catch (err) {
            console.error('[ST-Rust-Server] Error in characters-all-fast:', err);
            return res.status(500).json({ error: String(err) });
        }
    });

    // 3. Read-Only mmap JSONL chat tail + Line 0 oversized-blob filter
    registerPost(['/chat-tail-fast', '/api/plugins/st-rust-accelerator/chat-tail-fast'], (req, res) => {
        try {
            if (!addon || typeof addon.readChatTailFast !== 'function') {
                return res.status(503).json({ error: 'Rust Native Addon v4 is not available' });
            }

            const dirs = req && req.user && req.user.directories ? req.user.directories : null;
            if (!dirs || !dirs.chats) {
                return res.status(403).json({ error: 'Missing authenticated SillyTavern user chats directory' });
            }

            const body = req && req.body && typeof req.body === 'object' ? req.body : {};
            let chatsRoot;
            let safeChatPath;
            try {
                chatsRoot = assertSafePath(dirs.chats);
                const safeAvatar = validateSingleFileSegment(body.avatar_url, '.png');
                const rawFileName = validateSingleFileSegment(body.file_name, null);
                const fileBase = rawFileName.replace(/\.jsonl$/i, '');
                if (!fileBase || fileBase === '.' || fileBase === '..') {
                    throw new Error('Security violation: Invalid chat file_name');
                }

                const charFolderName = safeAvatar.replace('.png', '');
                if (!charFolderName || charFolderName === '.' || charFolderName === '..') {
                    throw new Error('Security violation: Invalid character folder name');
                }

                const charChatDir = path.resolve(chatsRoot, charFolderName);
                if (!isPathUnderParent(chatsRoot, charChatDir)) {
                    throw new Error('Security violation: Character chat directory escapes chats root');
                }

                safeChatPath = assertSafePath(path.resolve(charChatDir, `${fileBase}.jsonl`), ['.jsonl']);
                if (!isPathUnderParent(charChatDir, safeChatPath) || !isPathUnderParent(chatsRoot, safeChatPath)) {
                    throw new Error('Security violation: Chat file escapes character directory');
                }
            } catch (secErr) {
                return res.status(403).json({ error: secErr.message });
            }

            if (!fs.existsSync(safeChatPath)) {
                return res.status(404).json({ error: 'Chat file not found' });
            }

            const keepLastMessages = clampInteger(body.keepLastMessages, 15, 1, 500);
            const maxLine0FieldBytes = clampInteger(body.maxLine0FieldBytes, 4 * 1024 * 1024, 1024, 64 * 1024 * 1024);

            const tail = addon.readChatTailFast(safeChatPath, keepLastMessages, maxLine0FieldBytes);
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            res.setHeader('X-ST-Rust-Gear', '2');
            res.setHeader('X-ST-Rust-Read-Ms', String(Number(tail.durationMs || 0).toFixed(2)));
            return res.send(tail.jsonPayload);
        } catch (err) {
            console.error('[ST-Rust-Server] Error in chat-tail-fast:', err);
            return res.status(500).json({ error: String(err) });
        }
    });

    console.log('[ST-Rust-Server] Registered 3 Read-Only Native endpoints (/status, /characters-all-fast, /chat-tail-fast).');
}

/**
 * Cleans up resources during server plugin shutdown.
 *
 * @returns {Promise<void>}
 */
export async function exit() {
    console.log('[ST-Rust-Server] Cleaning up ST Rust Accelerator v4 Server Plugin resources.');
}
