import { DebugService } from './debug-service';
import { NodeService } from './node-service';
import { BadRequestError, ForbiddenError, NotFoundError } from '@src/common/errors';
import { Role } from '@src/common/policies';
import { createMockDatabase } from '../common/mock-utils';
import { UserContext } from './user-service';
import * as activityLogger from '@src/common/activity-logger';
import { EventTypes } from '@wbcsd/pact-api-client';

jest.mock('@src/common/activity-logger', () => ({
  logNodeConnection: jest.fn(),
}));

const SECRET_TOKEN = 'abcdefgh-the-middle-part-is-secret-wxyz';

const response = (
  body: unknown,
  { status = 200, statusText = 'OK', headers = {} as Record<string, string> } = {}
) => ({
  ok: status >= 200 && status < 300,
  status,
  statusText,
  headers: { get: (name: string) => headers[name] ?? null },
  json: async () => body,
  text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
});

const tokenResponse = () =>
  response({ access_token: SECRET_TOKEN, token_type: 'Bearer', expires_in: 3600 });

describe('DebugService', () => {
  let dbMocks: ReturnType<typeof createMockDatabase>;
  let nodeService: jest.Mocked<NodeService>;
  let debugService: DebugService;
  let mockFetch: jest.Mock;
  const realFetch = global.fetch;

  const adminUserContext: UserContext = {
    organizationId: 1,
    userId: 1,
    email: 'admin@example.com',
    role: Role.Administrator,
    policies: ['manage-connections-own-nodes'],
    status: 'enabled',
  };

  const regularUserContext: UserContext = {
    organizationId: 1,
    userId: 3,
    email: 'user@example.com',
    role: Role.User,
    policies: [],
    status: 'enabled',
  };

  const connection = {
    id: 7,
    fromNodeId: 1,
    targetNodeId: 2,
    clientId: 'operator-client',
    clientSecret: Buffer.from('operator-secret').toString('base64'),
    status: 'accepted',
  };
  const targetNode = {
    id: 2,
    type: 'external',
    apiUrl: 'https://external.example.com/pact/',
    authBaseUrl: 'https://auth.example.com',
    scope: 'all:read',
    audience: null,
    resource: null,
  };

  const mockResolvable = (overrides: Partial<typeof connection> = {}) => {
    dbMocks.executors.executeTakeFirst.mockResolvedValueOnce({ ...connection, ...overrides });
    nodeService.get.mockResolvedValueOnce({ id: 1, organizationId: 1, name: 'Node 1' } as any);
    dbMocks.executors.executeTakeFirstOrThrow.mockResolvedValueOnce(targetNode);
  };

  /** Token discovery succeeds and points at a separate token endpoint. */
  const discoveryResponse = () =>
    response({ token_endpoint: 'https://auth.example.com/oauth2/token' });

  beforeEach(() => {
    dbMocks = createMockDatabase();
    nodeService = { get: jest.fn(), getById: jest.fn() } as any;
    debugService = new DebugService(dbMocks.db as any, nodeService, 'http://localhost:3010');
    mockFetch = jest.fn();
    global.fetch = mockFetch as any;
  });

  afterEach(() => {
    global.fetch = realFetch;
    jest.clearAllMocks();
  });

  describe('access', () => {
    it('rejects users who may not use the connection', async () => {
      dbMocks.executors.executeTakeFirst.mockResolvedValueOnce(connection);
      nodeService.get.mockResolvedValueOnce({ id: 1, organizationId: 1 } as any);

      await expect(debugService.authenticate(regularUserContext, 7)).rejects.toThrow(
        ForbiddenError
      );
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('rejects a connection that is not active', async () => {
      dbMocks.executors.executeTakeFirst.mockResolvedValueOnce(undefined);

      await expect(debugService.authenticate(adminUserContext, 7)).rejects.toThrow(
        NotFoundError
      );
    });

    it('rejects a connection without credentials', async () => {
      mockResolvable({ clientId: null as any });

      await expect(debugService.authenticate(adminUserContext, 7)).rejects.toThrow(
        BadRequestError
      );
    });
  });

  describe('authenticate', () => {
    it('uses the discovered token endpoint and returns only a masked token', async () => {
      mockResolvable();
      mockFetch.mockResolvedValueOnce(discoveryResponse()).mockResolvedValueOnce(tokenResponse());

      const outcome = await debugService.authenticate(adminUserContext, 7);

      expect(mockFetch).toHaveBeenNthCalledWith(
        1,
        'https://auth.example.com/.well-known/openid-configuration',
        expect.objectContaining({ method: 'GET' })
      );
      expect(mockFetch).toHaveBeenNthCalledWith(
        2,
        'https://auth.example.com/oauth2/token',
        expect.objectContaining({
          method: 'POST',
          body: 'grant_type=client_credentials&scope=all%3Aread',
          headers: expect.objectContaining({
            Authorization: `Basic ${Buffer.from('operator-client:operator-secret').toString('base64')}`,
          }),
        })
      );
      expect(JSON.stringify(outcome)).not.toContain('middle-part');
      expect(outcome).toMatchObject({
        ok: true,
        result: {
          tokenEndpoint: 'https://auth.example.com/oauth2/token',
          tokenType: 'Bearer',
          expiresIn: 3600,
          accessToken: 'abcdefgh…wxyz',
        },
      });
    });

    it('falls back to {authBaseUrl}/auth/token when discovery is unavailable', async () => {
      mockResolvable();
      mockFetch
        .mockResolvedValueOnce(response('not found', { status: 404, statusText: 'Not Found' }))
        .mockResolvedValueOnce(tokenResponse());

      await debugService.authenticate(adminUserContext, 7);

      expect(mockFetch).toHaveBeenNthCalledWith(
        2,
        'https://auth.example.com/auth/token',
        expect.anything()
      );
    });

    it('returns the token request with Basic credentials masked', async () => {
      mockResolvable();
      mockFetch.mockResolvedValueOnce(discoveryResponse()).mockResolvedValueOnce(tokenResponse());

      const outcome = await debugService.authenticate(adminUserContext, 7);

      expect(outcome.request).toEqual({
        method: 'POST',
        url: 'https://auth.example.com/oauth2/token',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded',
          Authorization: 'Basic ***',
        },
        body: 'grant_type=client_credentials&scope=all%3Aread',
      });
    });

    it('reports a rejected authentication as a failed result', async () => {
      mockResolvable();
      mockFetch
        .mockResolvedValueOnce(discoveryResponse())
        .mockResolvedValueOnce(response('bad credentials', { status: 401, statusText: 'Unauthorized' }));

      const outcome = await debugService.authenticate(adminUserContext, 7);

      expect(outcome).toMatchObject({
        ok: false,
        error: 'Authentication failed: 401 Unauthorized - bad credentials',
        request: { headers: { Authorization: 'Basic ***' } },
      });
    });
  });

  describe('listFootprints', () => {
    it('authenticates, sanitizes filters and returns the data and pagination links', async () => {
      mockResolvable();
      mockFetch
        .mockResolvedValueOnce(discoveryResponse())
        .mockResolvedValueOnce(tokenResponse())
        .mockResolvedValueOnce(
          response(
            { data: [{ id: 'pf-1' }] },
            { headers: { Link: '<https://external.example.com/pact/3/footprints?offset=25>; rel="next"' } }
          )
        );

      const outcome = await debugService.listFootprints(adminUserContext, 7, {
        filters: {
          productId: [' urn:p:1 ', '', 5],
          status: 'Active',
          unknown: 'dropped',
        },
        limit: '25',
        offset: -3,
      });

      expect(mockFetch).toHaveBeenLastCalledWith(
        'https://external.example.com/pact/3/footprints?limit=25&productId=urn%3Ap%3A1&status=Active',
        expect.objectContaining({
          method: 'GET',
          headers: expect.objectContaining({ Authorization: `Bearer ${SECRET_TOKEN}` }),
        })
      );
      expect(outcome).toMatchObject({
        ok: true,
        result: {
          data: [{ id: 'pf-1' }],
          links: { next: 'https://external.example.com/pact/3/footprints?offset=25' },
        },
      });
    });

    it('returns the request with the Bearer token masked', async () => {
      mockResolvable();
      mockFetch
        .mockResolvedValueOnce(discoveryResponse())
        .mockResolvedValueOnce(tokenResponse())
        .mockResolvedValueOnce(response({ data: [] }));

      const outcome = await debugService.listFootprints(adminUserContext, 7, {});

      expect(JSON.stringify(outcome)).not.toContain('middle-part');
      expect(outcome.request).toEqual({
        method: 'GET',
        url: 'https://external.example.com/pact/3/footprints',
        headers: { Authorization: 'Bearer abcdefgh…wxyz', Accept: 'application/json' },
      });
    });

    it('reuses the token between calls on the same connection', async () => {
      mockResolvable();
      mockResolvable();
      mockFetch
        .mockResolvedValueOnce(discoveryResponse())
        .mockResolvedValueOnce(tokenResponse())
        .mockResolvedValueOnce(response({ data: [] }))
        .mockResolvedValueOnce(response({ data: [] }));

      await debugService.listFootprints(adminUserContext, 7, {});
      await debugService.listFootprints(adminUserContext, 7, {});

      expect(mockFetch).toHaveBeenCalledTimes(4); // discovery + token once, then two lists
    });

    it('requests a new token when the connection credentials changed', async () => {
      mockResolvable();
      mockResolvable({ clientSecret: Buffer.from('rotated').toString('base64') });
      mockFetch
        .mockResolvedValueOnce(discoveryResponse())
        .mockResolvedValueOnce(tokenResponse())
        .mockResolvedValueOnce(response({ data: [] }))
        .mockResolvedValueOnce(discoveryResponse())
        .mockResolvedValueOnce(tokenResponse())
        .mockResolvedValueOnce(response({ data: [] }));

      await debugService.listFootprints(adminUserContext, 7, {});
      await debugService.listFootprints(adminUserContext, 7, {});

      expect(mockFetch).toHaveBeenCalledTimes(6);
    });

    it('reports an upstream error as a failed result', async () => {
      mockResolvable();
      mockFetch
        .mockResolvedValueOnce(discoveryResponse())
        .mockResolvedValueOnce(tokenResponse())
        .mockResolvedValueOnce(response('no access', { status: 403, statusText: 'Forbidden' }));

      const outcome = await debugService.listFootprints(adminUserContext, 7, {});

      expect(outcome).toMatchObject({
        ok: false,
        error: 'List footprints failed: 403 Forbidden - no access',
      });
      expect(activityLogger.logNodeConnection).toHaveBeenCalledWith(
        1,
        2,
        'debug_list_footprints',
        expect.objectContaining({ ok: false })
      );
    });

    it('reports a network failure as a failed result', async () => {
      mockResolvable();
      mockFetch
        .mockResolvedValueOnce(discoveryResponse())
        .mockResolvedValueOnce(tokenResponse())
        .mockRejectedValueOnce(new Error('connect ECONNREFUSED'));

      const outcome = await debugService.listFootprints(adminUserContext, 7, {});

      expect(outcome).toMatchObject({ ok: false, error: 'connect ECONNREFUSED' });
    });
  });

  describe('sendRequestCreated', () => {
    it('posts a RequestCreated event with the given filters', async () => {
      mockResolvable();
      mockFetch
        .mockResolvedValueOnce(discoveryResponse())
        .mockResolvedValueOnce(tokenResponse())
        .mockResolvedValueOnce(response({}));

      const outcome = await debugService.sendRequestCreated(adminUserContext, 7, {
        filters: { geography: ['FR'], unknown: 'dropped' },
      });

      expect(outcome.ok).toBe(true);
      expect(outcome.request).toMatchObject({
        method: 'POST',
        url: 'https://external.example.com/pact/3/events',
        headers: { Authorization: 'Bearer abcdefgh…wxyz', 'Content-Type': 'application/json' },
        body: {
          type: EventTypes.RequestCreated,
          specversion: '1.0',
          source: 'http://localhost:3010/api/nodes/1',
          data: { geography: ['FR'] },
        },
      });
      expect(outcome).toMatchObject({
        result: { eventId: (outcome.request!.body as { id: string }).id },
      });
    });

    it('reports an upstream error as a failed result', async () => {
      mockResolvable();
      mockFetch
        .mockResolvedValueOnce(discoveryResponse())
        .mockResolvedValueOnce(tokenResponse())
        .mockResolvedValueOnce(response('denied', { status: 403, statusText: 'Forbidden' }));

      const outcome = await debugService.sendRequestCreated(adminUserContext, 7, {});

      expect(outcome).toMatchObject({
        ok: false,
        error: 'Send event failed: 403 Forbidden - denied',
      });
      expect(activityLogger.logNodeConnection).toHaveBeenCalledWith(
        1,
        2,
        'debug_send_event',
        expect.objectContaining({ ok: false })
      );
    });
  });
});
