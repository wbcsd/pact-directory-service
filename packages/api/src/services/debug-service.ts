import { Kysely } from 'kysely';
import crypto from 'crypto';
import { Database } from '@src/database/types';
import { NotFoundError, ForbiddenError, BadRequestError } from '@src/common/errors';
import { logNodeConnection } from '@src/common/activity-logger';
import { FootprintFilters, EventTypes } from '@wbcsd/pact-api-client';
import { UserContext } from './user-service';
import { NodeService } from './node-service';

/** The request sent to the target node, with credentials masked. */
export interface DebugRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: unknown;
}

/** Outcome of a call made through the Debug tool against a target node. */
export type DebugResult<T> =
  | { ok: true; durationMs: number; request: DebugRequest | null; result: T }
  | { ok: false; durationMs: number; request: DebugRequest | null; error: string };

const PACT_MAJOR_VERSION = '3';
// Same safety margin the PACT API client uses before a token expires.
const TOKEN_EXPIRY_BUFFER_SECONDS = 300;

const STRING_FILTERS = ['productId', 'companyId', 'geography', 'classification'] as const;
const SCALAR_FILTERS = ['status', 'validOn', 'validAfter', 'validBefore'] as const;

/** Keep only known footprint filters, with the right shapes, from untrusted input. */
function sanitizeFootprintFilters(input: unknown): FootprintFilters {
  const filters: FootprintFilters = {};
  if (!input || typeof input !== 'object') return filters;
  const raw = input as Record<string, unknown>;

  for (const key of STRING_FILTERS) {
    const value = raw[key];
    if (Array.isArray(value)) {
      const items = value
        .filter((v): v is string => typeof v === 'string')
        .map((v) => v.trim())
        .filter(Boolean);
      if (items.length > 0) filters[key] = items;
    }
  }
  for (const key of SCALAR_FILTERS) {
    const value = raw[key];
    if (typeof value === 'string' && value.trim()) filters[key] = value.trim();
  }
  return filters;
}

function toPositiveInt(value: unknown): number | undefined {
  const n = typeof value === 'string' ? Number(value) : value;
  return typeof n === 'number' && Number.isInteger(n) && n > 0 ? n : undefined;
}

function maskToken(token: string): string {
  return token.length > 16 ? `${token.slice(0, 8)}…${token.slice(-4)}` : '…';
}

function maskHeaders(headers: Record<string, string>): Record<string, string> {
  const masked = { ...headers };
  for (const name of Object.keys(masked)) {
    if (name.toLowerCase() !== 'authorization') continue;
    const [scheme, ...rest] = masked[name].split(' ');
    masked[name] = `${scheme} ${scheme.toLowerCase() === 'bearer' ? maskToken(rest.join(' ')) : '***'}`;
  }
  return masked;
}

/** Performs, and records, one HTTP request to the target node. */
type Send = (request: RequestInit & { url: string; method: string }) => Promise<Response>;

/** What is needed to call the target node of a connection. */
interface ConnectionTarget {
  connectionId: number;
  fromNodeId: number;
  targetNodeId: number;
  organizationId: number;
  baseUrl: string;
  source: string;
  clientId: string;
  clientSecret: string;
  authBaseUrl?: string;
  scope?: string;
  audience?: string;
  resource?: string;
}

interface TokenCacheEntry {
  /** Changes when the credentials or target settings change, invalidating the entry. */
  stamp: string;
  tokenEndpoint?: string;
  token?: { accessToken: string; tokenType: string; expiresIn: number; expiresAt: number };
}

/**
 * Debug tool: lets a user call the PACT API of a connection's target node
 * interactively, using the connection's stored credentials. Requests are made
 * here, rather than through the PACT API client, so each one can be reported
 * back exactly as it was sent.
 */
export class DebugService {
  /** Access tokens are kept per connection and reused between calls. */
  private tokens = new Map<number, TokenCacheEntry>();

  constructor(
    private db: Kysely<Database>,
    private nodeService: NodeService,
    private directoryApiBaseUrl: string
  ) {}

  private decryptSecret(encrypted: string): string {
    return Buffer.from(encrypted, 'base64').toString('utf-8');
  }

  /** Load an accepted outgoing connection, after checking that the caller may use it. */
  private async resolveConnection(
    context: UserContext,
    connectionId: number
  ): Promise<ConnectionTarget> {
    const connection = await this.db
      .selectFrom('connections')
      .selectAll()
      .where('id', '=', connectionId)
      .where('status', '=', 'accepted')
      .executeTakeFirst();

    if (!connection) {
      throw new NotFoundError('Connection not found or not active');
    }

    const fromNode = await this.nodeService.get(context, connection.fromNodeId);

    const allowed =
      context.policies.includes('manage-connections-all-nodes') ||
      (context.policies.includes('manage-connections-own-nodes') &&
        context.organizationId === fromNode.organizationId);

    if (!allowed) {
      throw new ForbiddenError('You are not allowed to use this connection');
    }

    const targetNode = await this.db
      .selectFrom('nodes')
      .select(['id', 'apiUrl', 'authBaseUrl', 'scope', 'audience', 'resource'])
      .where('id', '=', connection.targetNodeId)
      .executeTakeFirstOrThrow();

    if (!connection.clientId || !connection.clientSecret) {
      throw new BadRequestError('No credentials are configured for this connection');
    }

    return {
      connectionId,
      fromNodeId: connection.fromNodeId,
      targetNodeId: connection.targetNodeId,
      organizationId: fromNode.organizationId,
      baseUrl: targetNode.apiUrl
        ? targetNode.apiUrl.replace(/\/$/, '')
        : `${this.directoryApiBaseUrl}/api/nodes/${targetNode.id}`,
      source: `${this.directoryApiBaseUrl}/api/nodes/${connection.fromNodeId}`,
      clientId: connection.clientId,
      clientSecret: this.decryptSecret(connection.clientSecret),
      authBaseUrl: targetNode.authBaseUrl ?? undefined,
      scope: targetNode.scope ?? undefined,
      audience: targetNode.audience ?? undefined,
      resource: targetNode.resource ?? undefined,
    };
  }

  /** The token cache entry for a connection, reset when its settings have changed. */
  private cacheEntry(target: ConnectionTarget): TokenCacheEntry {
    const stamp = JSON.stringify([
      target.baseUrl,
      target.clientId,
      target.clientSecret,
      target.authBaseUrl,
      target.scope,
      target.audience,
      target.resource,
    ]);
    let entry = this.tokens.get(target.connectionId);
    if (!entry || entry.stamp !== stamp) {
      entry = { stamp };
      this.tokens.set(target.connectionId, entry);
    }
    return entry;
  }

  /**
   * Run a call against the target node. The call receives a `send` function that
   * performs (and records) its HTTP requests. An upstream failure is reported as
   * a result rather than an error so the Debug tool can display it; the last
   * request sent is the action itself, earlier ones are token discovery/refresh.
   */
  private async timedCall<T>(
    call: (send: Send) => Promise<T>
  ): Promise<DebugResult<T>> {
    const startedAt = Date.now();
    const requests: DebugRequest[] = [];
    const send: Send = ({ url, ...init }) => {
      const headers = (init.headers ?? {}) as Record<string, string>;
      let body: unknown = init.body;
      if (typeof body === 'string' && headers['Content-Type']?.includes('json')) {
        try {
          body = JSON.parse(body);
        } catch {
          // keep the raw string
        }
      }
      requests.push({
        method: init.method,
        url,
        headers: maskHeaders(headers),
        ...(body !== undefined && { body }),
      });
      return fetch(url, init);
    };
    const lastRequest = () => requests[requests.length - 1] ?? null;

    try {
      const result = await call(send);
      return { ok: true, durationMs: Date.now() - startedAt, request: lastRequest(), result };
    } catch (error) {
      return {
        ok: false,
        durationMs: Date.now() - startedAt,
        request: lastRequest(),
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * Resolve the token endpoint with OpenID Connect discovery, falling back to
   * `{authBaseUrl}/auth/token`. Remembered per connection.
   */
  private async resolveTokenEndpoint(
    target: ConnectionTarget,
    entry: TokenCacheEntry,
    send: Send
  ): Promise<string> {
    if (entry.tokenEndpoint) return entry.tokenEndpoint;

    const authBaseUrl = (target.authBaseUrl ?? target.baseUrl).replace(/\/$/, '');
    try {
      const response = await send({
        method: 'GET',
        url: `${authBaseUrl}/.well-known/openid-configuration`,
      });
      if (response.ok) {
        const discovery = await response.json();
        if (discovery.token_endpoint) {
          entry.tokenEndpoint = discovery.token_endpoint as string;
          return entry.tokenEndpoint;
        }
      }
    } catch {
      // Discovery not available, fall through to the default
    }

    entry.tokenEndpoint = `${authBaseUrl}/auth/token`;
    return entry.tokenEndpoint;
  }

  /** Request a new access token (client credentials flow, HTTP Basic client auth) and cache it. */
  private async requestToken(
    target: ConnectionTarget,
    entry: TokenCacheEntry,
    send: Send
  ) {
    const url = await this.resolveTokenEndpoint(target, entry, send);

    const body = new URLSearchParams({ grant_type: 'client_credentials' });
    if (target.scope) body.set('scope', target.scope);
    if (target.audience) body.set('audience', target.audience);
    if (target.resource) body.set('resource', target.resource);

    const credentials = Buffer.from(`${target.clientId}:${target.clientSecret}`).toString('base64');
    const response = await send({
      method: 'POST',
      url,
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
        Authorization: `Basic ${credentials}`,
      },
      body: body.toString(),
    });

    if (!response.ok) {
      throw new Error(
        `Authentication failed: ${response.status} ${response.statusText} - ${await response.text()}`
      );
    }

    const data = await response.json();
    const expiresIn: number = data.expires_in || 3600;
    entry.token = {
      accessToken: data.access_token,
      tokenType: data.token_type ?? 'Bearer',
      expiresIn,
      expiresAt: Date.now() + (expiresIn - TOKEN_EXPIRY_BUFFER_SECONDS) * 1000,
    };
    return { tokenEndpoint: url, ...entry.token };
  }

  /** The cached access token, requesting a new one if there is none or it has expired. */
  private async ensureToken(
    target: ConnectionTarget,
    send: Send
  ): Promise<string> {
    const entry = this.cacheEntry(target);
    if (!entry.token || entry.token.expiresAt <= Date.now()) {
      await this.requestToken(target, entry, send);
    }
    return entry.token!.accessToken;
  }

  /**
   * Obtain a fresh access token for a connection. The token is kept server-side
   * for the following calls; only a masked preview is returned.
   */
  async authenticate(context: UserContext, connectionId: number) {
    const target = await this.resolveConnection(context, connectionId);

    return this.timedCall(async (send) => {
      const token = await this.requestToken(target, this.cacheEntry(target), send);
      return {
        tokenEndpoint: token.tokenEndpoint,
        tokenType: token.tokenType,
        expiresIn: token.expiresIn,
        expiresAt: new Date(Date.now() + token.expiresIn * 1000).toISOString(),
        accessToken: maskToken(token.accessToken),
        accessTokenLength: token.accessToken.length,
      };
    });
  }

  /**
   * Call ListFootprints on the target node of a connection.
   */
  async listFootprints(
    context: UserContext,
    connectionId: number,
    params: { filters?: unknown; limit?: unknown; offset?: unknown } = {}
  ) {
    const target = await this.resolveConnection(context, connectionId);
    const filters = sanitizeFootprintFilters(params.filters);
    const limit = toPositiveInt(params.limit);
    const offset = toPositiveInt(params.offset);

    const query = new URLSearchParams();
    if (limit) query.set('limit', String(limit));
    if (offset) query.set('offset', String(offset));
    for (const key of STRING_FILTERS) {
      filters[key]?.forEach((value) => query.append(key, value));
    }
    for (const key of SCALAR_FILTERS) {
      const value = filters[key];
      if (value) query.set(key, value);
    }
    const queryString = query.toString();
    const url = `${target.baseUrl}/${PACT_MAJOR_VERSION}/footprints${queryString ? `?${queryString}` : ''}`;

    const outcome = await this.timedCall(async (send) => {
      const token = await this.ensureToken(target, send);
      const response = await send({
        method: 'GET',
        url,
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      });
      if (!response.ok) {
        throw new Error(
          `List footprints failed: ${response.status} ${response.statusText} - ${await response.text()}`
        );
      }

      const body = await response.json();
      const links: Record<string, string> = {};
      for (const part of (response.headers.get('Link') ?? '').split(',')) {
        const match = part.match(/<([^>]+)>;\s*rel="([^"]+)"/);
        if (match) links[match[2]] = match[1];
      }
      return { data: body.data ?? [], ...(Object.keys(links).length > 0 && { links }) };
    });

    logNodeConnection(target.fromNodeId, target.targetNodeId, 'debug_list_footprints', {
      connectionId,
      ok: outcome.ok,
      filters,
      organizationId: target.organizationId,
      userId: context.userId,
    });

    return outcome;
  }

  /**
   * Send a RequestCreated event to the target node of a connection.
   */
  async sendRequestCreated(
    context: UserContext,
    connectionId: number,
    params: { filters?: unknown } = {}
  ) {
    const target = await this.resolveConnection(context, connectionId);
    const filters = sanitizeFootprintFilters(params.filters);

    const outcome = await this.timedCall(async (send) => {
      const token = await this.ensureToken(target, send);
      const eventId = crypto.randomUUID();
      const response = await send({
        method: 'POST',
        url: `${target.baseUrl}/${PACT_MAJOR_VERSION}/events`,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: EventTypes.RequestCreated,
          specversion: '1.0',
          id: eventId,
          source: target.source,
          time: new Date().toISOString(),
          data: filters,
        }),
      });
      if (!response.ok) {
        throw new Error(
          `Send event failed: ${response.status} ${response.statusText} - ${await response.text()}`
        );
      }
      return { type: EventTypes.RequestCreated, eventId, data: filters };
    });

    logNodeConnection(target.fromNodeId, target.targetNodeId, 'debug_send_event', {
      connectionId,
      ok: outcome.ok,
      type: EventTypes.RequestCreated,
      filters,
      organizationId: target.organizationId,
      userId: context.userId,
    });

    return outcome;
  }
}
