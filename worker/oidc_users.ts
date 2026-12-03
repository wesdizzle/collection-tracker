/**
 * OIDC user provisioning and edge session resolution.
 */

import {
  SessionUser,
  OidcIdTokenClaims,
  verifySession,
  generateRandomBase64Url,
  parseCookies,
  readSessionCookie,
  timingSafeEqualStrings,
} from './auth';
import {
  type DbUserRow,
  type Env,
  getEdgeCache,
  getSessionSecret,
  invalidateEdgeApiCache,
  isSafeLoopbackDevBypass,
  putEdgeCacheEntry,
} from './runtime_env';
import {
  loadMetaSnapshotForFallback,
  markDbDirty,
  snapshotRowToDbUserRow,
} from './catalog_snapshots';

async function resolveUniqueOidcUsername(
  env: Env,
  desiredUsername: string,
  excludeUserId?: number,
): Promise<string> {
  const base = desiredUsername.trim() || 'collector';
  const existingOwner = (await env.DB.prepare(
    'SELECT id FROM users WHERE username = ? COLLATE NOCASE',
  )
    .bind(base)
    .first()) as { id: number } | null;

  if (
    !existingOwner ||
    (excludeUserId !== undefined && existingOwner.id === excludeUserId)
  ) {
    return base;
  }

  for (let attempt = 0; attempt < 6; attempt++) {
    // Safe regex boundary: strips non-alphanumerics from random base64url token to form safe username suffixes.
    const suffix =
      generateRandomBase64Url(4)
        .toLowerCase()
        .replace(/[^a-z0-9]/g, '')
        .slice(0, 6) || Math.random().toString(36).slice(2, 8);
    const candidate = `${base}_${suffix}`;
    const conflict = (await env.DB.prepare(
      'SELECT id FROM users WHERE username = ? COLLATE NOCASE',
    )
      .bind(candidate)
      .first()) as { id: number } | null;
    if (!conflict) {
      return candidate;
    }
  }
  return `${base}_${Date.now().toString(36)}`;
}

/**
 * Synchronizes or resolves a verified OIDC user against the D1 `users` table.
 * - Binds returning users by immutable `oidc_sub` first.
 * - Links pre-seeded row `id = 1` (`oidc_sub IS NULL`) ONLY when `claims.email_verified === true`
 *   and `claims.email` matches `env.ADMIN_EMAIL`. Never links by mutable `username`!
 * - Disambiguates colliding `preferred_username` values with a short random suffix.
 * - Performs diff-only updates so unchanged repeat logins incur 0 D1 writes.
 */
export class OidcStorageUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OidcStorageUnavailableError';
  }
}

export async function syncOrResolveOidcUser(
  env: Env,
  claims: OidcIdTokenClaims,
  requestUrl?: string,
): Promise<DbUserRow> {
  const sub = String(claims.sub || '').trim();
  if (!sub) {
    throw new Error('Missing OIDC subject claim.');
  }
  const rawEmail = (claims.email || '').toLowerCase().trim();
  const rawUsername = (
    claims.preferred_username ||
    (rawEmail ? rawEmail.split('@')[0] : '') ||
    `user_${sub}`
  ).trim();
  const claimDisplayName =
    typeof claims.name === 'string' && claims.name.trim().length > 0
      ? claims.name.trim()
      : null;

  const selectCols =
    'SELECT id, username, oidc_sub, is_public, home_region, display_name, bio FROM users';
  let fetchedExisting: DbUserRow | undefined;

  try {
    let existing = (await env.DB.prepare(
      `${selectCols} WHERE oidc_sub = ? AND oidc_sub IS NOT NULL`,
    )
      .bind(sub)
      .first()) as DbUserRow | null;

    if (
      !existing &&
      claims.email_verified === true &&
      rawEmail &&
      env.ADMIN_EMAIL &&
      rawEmail === env.ADMIN_EMAIL.trim().toLowerCase()
    ) {
      existing = (await env.DB.prepare(
        `${selectCols} WHERE id = 1 AND oidc_sub IS NULL`,
      ).first()) as DbUserRow | null;
    }

    if (existing) {
      fetchedExisting = existing;
      let nextUsername = existing.username;
      if (
        rawUsername &&
        rawUsername.toLowerCase() !== existing.username.toLowerCase()
      ) {
        const alreadyDisambiguated = existing.username
          .toLowerCase()
          .startsWith(`${rawUsername.toLowerCase()}_`);
        const ownerOfRaw = (await env.DB.prepare(
          'SELECT id FROM users WHERE username = ? COLLATE NOCASE',
        )
          .bind(rawUsername)
          .first()) as { id: number } | null;

        if (!ownerOfRaw || ownerOfRaw.id === existing.id) {
          nextUsername = rawUsername;
        } else if (!alreadyDisambiguated) {
          nextUsername = await resolveUniqueOidcUsername(
            env,
            rawUsername,
            existing.id,
          );
        }
      }

      const nextDisplayName = existing.display_name || claimDisplayName;
      const usernameChanged = existing.username !== nextUsername;
      const oidcSubMissing = !existing.oidc_sub;
      const needsUpdate =
        oidcSubMissing ||
        usernameChanged ||
        (!existing.display_name && Boolean(claimDisplayName));

      if (needsUpdate) {
        const prevUsername = existing.username;
        await env.DB.prepare(
          `UPDATE users
           SET oidc_sub = COALESCE(oidc_sub, ?),
               username = ?,
               display_name = COALESCE(display_name, ?),
               updated_at = CURRENT_TIMESTAMP
           WHERE id = ?`,
        )
          .bind(sub, nextUsername, claimDisplayName, existing.id)
          .run();
        if (usernameChanged) {
          await invalidateEdgeApiCache(requestUrl, {
            userId: existing.id,
            username: nextUsername,
            previousUsername: prevUsername,
          });
        }
        await markDbDirty(env);
        existing = {
          ...existing,
          oidc_sub: existing.oidc_sub || sub,
          username: nextUsername,
          display_name: nextDisplayName,
        };
      }
      return existing;
    }

    const uniqueUsername = await resolveUniqueOidcUsername(
      env,
      rawUsername || `user_${sub}`,
    );
    await env.DB.prepare(
      `INSERT INTO users (username, oidc_sub, is_public, home_region, display_name)
       VALUES (?, ?, 0, 'USA', ?)`,
    )
      .bind(uniqueUsername, sub, claimDisplayName)
      .run();
    await markDbDirty(env);

    const created = (await env.DB.prepare(
      `${selectCols} WHERE oidc_sub = ? AND oidc_sub IS NOT NULL`,
    )
      .bind(sub)
      .first()) as DbUserRow | null;
    if (!created) {
      throw new Error('Failed to provision OIDC user in D1.');
    }
    return created;
  } catch (err) {
    console.warn(
      '[OIDC] D1 user resolution/provisioning failed; falling back to R2/claims:',
      err,
    );
    if (fetchedExisting) {
      return fetchedExisting;
    }
    const snapshot = await loadMetaSnapshotForFallback(env.BACKUP_BUCKET);
    const r2Users = snapshot?.tables?.['users'] || [];
    const bySubRow = r2Users.find(
      (u) =>
        u['oidc_sub'] !== null &&
        u['oidc_sub'] !== undefined &&
        String(u['oidc_sub']) === sub,
    );
    if (bySubRow) {
      return snapshotRowToDbUserRow(bySubRow);
    }
    if (
      claims.email_verified === true &&
      rawEmail &&
      env.ADMIN_EMAIL &&
      rawEmail === env.ADMIN_EMAIL.trim().toLowerCase()
    ) {
      const legacyAdminRow = r2Users.find(
        (u) => Number(u['id']) === 1 && !u['oidc_sub'],
      );
      if (legacyAdminRow) {
        return snapshotRowToDbUserRow(legacyAdminRow);
      }
    }
    throw new OidcStorageUnavailableError(
      'OIDC storage backend unavailable for unprovisioned user',
    );
  }
}

const SESSION_REVOKED_KEY_PREFIX = 'session_revoked_before_ms:';

function getSessionRevocationCacheKey(userId: number): Request {
  return new Request(
    `https://edge-cache.internal/session-revocation/user:${userId}`,
  );
}

function parseRevokedMsValue(val: unknown): number {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string') {
    const trimmed = val.trim();
    const parsed = Number(trimmed);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return 0;
}

export async function getUserSessionRevokedBeforeMs(
  env: Env,
  userId: number,
): Promise<number> {
  const edgeCache = await getEdgeCache();
  const cacheKey = getSessionRevocationCacheKey(userId);
  if (edgeCache) {
    const cached = await edgeCache.match(cacheKey).catch(() => null);
    if (cached) {
      try {
        const parsed = (await cached.clone().json()) as {
          revokedBeforeMs?: unknown;
        };
        if (
          typeof parsed.revokedBeforeMs === 'number' &&
          Number.isFinite(parsed.revokedBeforeMs)
        ) {
          return parsed.revokedBeforeMs;
        }
      } catch {
        // Ignore malformed cache entry
      }
    }
  }

  const syncKey = `${SESSION_REVOKED_KEY_PREFIX}${userId}`;
  let revokedBeforeMs = 0;
  let d1Ok = true;
  if (env.DB && typeof env.DB.prepare === 'function') {
    try {
      const row = (await env.DB.prepare(
        'SELECT value FROM sync_state WHERE key = ?',
      )
        .bind(syncKey)
        .first()) as { value?: string } | null;
      if (row) {
        revokedBeforeMs = parseRevokedMsValue(row.value);
      }
    } catch {
      d1Ok = false;
      const snapshot = await loadMetaSnapshotForFallback(env.BACKUP_BUCKET);
      const r2SyncState = snapshot?.tables?.['sync_state'] || [];
      const match = r2SyncState.find((r) => String(r['key'] || '') === syncKey);
      if (match) {
        revokedBeforeMs = parseRevokedMsValue(match['value']);
      }
    }
  }

  if (d1Ok && edgeCache) {
    await putEdgeCacheEntry(
      edgeCache,
      cacheKey,
      new Response(JSON.stringify({ revokedBeforeMs }), {
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'public, max-age=60',
        },
      }),
      false,
    );
  }

  return revokedBeforeMs;
}

export async function recordUserSessionRevocation(
  env: Env,
  userId: number,
  username: string,
  nowMs: number = Date.now(),
  requestUrl?: string,
): Promise<void> {
  const syncKey = `${SESSION_REVOKED_KEY_PREFIX}${userId}`;
  await env.DB.prepare(
    `INSERT INTO sync_state (key, value, updated_at)
     VALUES (?, ?, datetime('now'))
     ON CONFLICT(key) DO UPDATE SET
       value = excluded.value,
       updated_at = datetime('now')`,
  )
    .bind(syncKey, String(nowMs))
    .run();
  await markDbDirty(env);

  const edgeCache = await getEdgeCache();
  if (edgeCache) {
    await putEdgeCacheEntry(
      edgeCache,
      getSessionRevocationCacheKey(userId),
      new Response(JSON.stringify({ revokedBeforeMs: nowMs }), {
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'public, max-age=60',
        },
      }),
      false,
    );
  }

  await invalidateEdgeApiCache(requestUrl, {
    userId,
    username,
  });
}

/**
 * Resolves the authenticated SessionUser from the signed session cookie (`__Host-app_user_session`
 * or `app_user_session`), constant-time admin key header, or safe local loopback dev fallback.
 */
export async function resolveSessionUser(
  request: Request,
  env: Env,
  _ctx?: ExecutionContext,
): Promise<SessionUser | null> {
  const url = new URL(request.url);
  const cookieHeader = request.headers.get('Cookie');
  const cookies = parseCookies(cookieHeader);
  const token = readSessionCookie(cookies);
  const secret = getSessionSecret(env, url);

  if (token && secret) {
    const user = await verifySession(token, secret);
    if (user) {
      const revokedBeforeMs = await getUserSessionRevokedBeforeMs(env, user.id);
      const tokenIssuedMs =
        user.iatMs ?? (user.iat !== undefined ? user.iat * 1000 : 0);
      if (revokedBeforeMs > 0 && tokenIssuedMs <= revokedBeforeMs) {
        return null;
      }
      return user;
    }
  }

  const adminKey = request.headers.get('x-admin-key');
  if (
    (env.ADMIN_KEY &&
      adminKey &&
      timingSafeEqualStrings(adminKey, env.ADMIN_KEY)) ||
    isSafeLoopbackDevBypass(request, url, env)
  ) {
    return {
      id: 1,
      username: 'admin',
      role: 'admin',
      homeRegion: 'USA',
    };
  }

  return null;
}
