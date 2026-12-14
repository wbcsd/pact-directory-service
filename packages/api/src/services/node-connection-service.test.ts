import { NodeConnectionService } from './node-connection-service';
import { NodeService } from './node-service';
import { EmailService } from './email-service';
import { BadRequestError, NotFoundError, ForbiddenError } from '@src/common/errors';
import { Role } from '@src/common/policies';
import { createMockDatabase } from '../common/mock-utils';
import { UserContext } from './user-service';
import { ListQuery } from '@src/common/list-query';
import * as activityLogger from '@src/common/activity-logger';

// Mock activity logger
jest.mock('@src/common/activity-logger', () => ({
  logNodeConnection: jest.fn(),
}));

// Mock activity logger with synchronous mock
jest.mock('@src/common/activity-logger', () => ({
  logNodeConnection: jest.fn(),
}));

describe('NodeConnectionService', () => {
  let dbMocks: ReturnType<typeof createMockDatabase>;
  let nodeService: jest.Mocked<NodeService>;
  let emailService: jest.Mocked<EmailService>;
  let connectionService: NodeConnectionService;

  const adminUserContext: UserContext = {
    organizationId: 1,
    userId: 1,
    email: 'admin@example.com',
    role: Role.Administrator,
    policies: ['manage-connections-own-nodes'],
    status: 'enabled',
  };

  const rootUserContext: UserContext = {
    organizationId: 1,
    userId: 2,
    email: 'root@example.com',
    role: Role.Root,
    policies: ['manage-connections-all-nodes'],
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

  beforeEach(() => {
    dbMocks = createMockDatabase();
    nodeService = {
      get: jest.fn(),
      getById: jest.fn(),
    } as any;
    emailService = {
      sendConnectionRequestEmail: jest.fn(),
      sendConnectionAcceptedEmail: jest.fn(),
    } as any;
    connectionService = new NodeConnectionService(
      dbMocks.db as any,
      nodeService,
      emailService,
      'http://localhost:3010'  // directoryApiBaseUrl for testing
    );
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('createInvitation', () => {
    it('should throw BadRequestError if nodes are the same', async () => {
      await expect(
        connectionService.createInvitation(adminUserContext, 1, {
          targetNodeId: 1,
        })
      ).rejects.toThrow(BadRequestError);
    });

    it('should throw ForbiddenError if user does not have permission', async () => {
      nodeService.get.mockResolvedValueOnce({
        id: 1,
        organizationId: 2, // Different org from context
        name: 'Node 1',
        type: 'internal',
        apiUrl: 'http://example.com',
        status: 'active',
        createdAt: new Date(),
        updatedAt: new Date(),
      } as any);
      nodeService.getById.mockResolvedValueOnce({
        id: 2,
        organizationId: 3,
        discoverable: false,
        name: 'Node 2',
        type: 'internal',
        apiUrl: 'http://example2.com',
        status: 'active',
        createdAt: new Date(),
        updatedAt: new Date(),
      } as any);

      await expect(
        connectionService.createInvitation(adminUserContext, 1, {
          targetNodeId: 2,
        })
      ).rejects.toThrow(ForbiddenError);
    });

    it('should throw BadRequestError if connection already exists', async () => {
      nodeService.get.mockResolvedValueOnce({
        id: 1,
        organizationId: 1,
        name: 'Node 1',
        type: 'internal',
        apiUrl: 'http://example.com',
        status: 'active',
        createdAt: new Date(),
        updatedAt: new Date(),
      } as any);
      // Target node is discoverable so the cross-org guard passes
      nodeService.getById.mockResolvedValueOnce({
        id: 2,
        organizationId: 2,
        discoverable: true,
        name: 'Node 2',
        type: 'internal',
        apiUrl: 'http://example2.com',
        status: 'active',
        createdAt: new Date(),
        updatedAt: new Date(),
      } as any);

      dbMocks.executors.executeTakeFirst.mockResolvedValueOnce({
        id: 1,
        fromNodeId: 1,
        targetNodeId: 2,
        status: 'accepted',
      });

      await expect(
        connectionService.createInvitation(adminUserContext, 1, {
          targetNodeId: 2,
        })
      ).rejects.toThrow(BadRequestError);
    });

    it('should create invitation successfully', async () => {
      nodeService.get.mockResolvedValueOnce({
        id: 1,
        organizationId: 1,
        organizationName: 'Org 1',
        name: 'Node 1',
        type: 'internal',
        apiUrl: 'http://example.com',
        status: 'active',
        createdAt: new Date(),
        updatedAt: new Date(),
      } as any);
      // Target node is discoverable (cross-org)
      nodeService.getById.mockResolvedValueOnce({
        id: 2,
        organizationId: 2,
        discoverable: true,
        name: 'Node 2',
        type: 'internal',
        apiUrl: 'http://example2.com',
        status: 'active',
        createdAt: new Date(),
        updatedAt: new Date(),
      } as any);

      dbMocks.executors.executeTakeFirst.mockResolvedValueOnce(null); // No existing connection
      // delete rejected connections, then admin email query (one admin → one email sent)
      dbMocks.executors.execute
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce([{ email: 'admin@target.com', fullName: 'Target Admin' }]);

      const mockConnection = {
        id: 1,
        fromNodeId: 1,
        targetNodeId: 2,
        clientId: 'test-client-id',
        clientSecret: 'encrypted-secret',
        status: 'pending',
        createdAt: new Date(),
        updatedAt: new Date(),
        expiresAt: null,
      };

      dbMocks.executors.executeTakeFirstOrThrow.mockResolvedValueOnce(mockConnection);

      const result = await connectionService.createInvitation(adminUserContext, 1, {
        targetNodeId: 2,
      });

      expect(result.status).toBe('pending');
      expect(result.fromNodeId).toBe(1);
      expect(result.targetNodeId).toBe(2);
      expect(emailService.sendConnectionRequestEmail).toHaveBeenCalled();
      
      // Verify activity logging
      expect(activityLogger.logNodeConnection).toHaveBeenCalledWith(
        1,
        2,
        'invitation_sent',
        expect.objectContaining({
          connectionId: 1,
          fromNodeName: 'Node 1',
          targetNodeName: 'Node 2',
          organizationId: 1,
          userId: 1,
        })
      );
    });

    it('should require credentials when the target node is external', async () => {
      nodeService.get.mockResolvedValueOnce({
        id: 1,
        organizationId: 1,
        organizationName: 'Org 1',
        name: 'Node 1',
        type: 'internal',
        apiUrl: 'http://example.com',
        status: 'active',
        createdAt: new Date(),
        updatedAt: new Date(),
      } as any);
      nodeService.getById.mockResolvedValueOnce({
        id: 2,
        organizationId: 1,
        discoverable: true,
        name: 'External Node',
        type: 'external',
        apiUrl: 'http://external.example.com',
        status: 'active',
        createdAt: new Date(),
        updatedAt: new Date(),
      } as any);

      dbMocks.executors.executeTakeFirst.mockResolvedValueOnce(null);
      dbMocks.executors.execute.mockResolvedValueOnce(undefined);

      await expect(
        connectionService.createInvitation(adminUserContext, 1, { targetNodeId: 2 })
      ).rejects.toThrow(BadRequestError);
    });

    it('should connect immediately to an external target using operator-issued credentials', async () => {
      nodeService.get.mockResolvedValueOnce({
        id: 1,
        organizationId: 1,
        organizationName: 'Org 1',
        name: 'Node 1',
        type: 'internal',
        apiUrl: 'http://example.com',
        status: 'active',
        createdAt: new Date(),
        updatedAt: new Date(),
      } as any);
      nodeService.getById.mockResolvedValueOnce({
        id: 2,
        organizationId: 1,
        discoverable: true,
        name: 'External Node',
        type: 'external',
        apiUrl: 'http://external.example.com',
        status: 'active',
        createdAt: new Date(),
        updatedAt: new Date(),
      } as any);

      dbMocks.executors.executeTakeFirst.mockResolvedValueOnce(null);
      dbMocks.executors.execute
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce([]);
      dbMocks.executors.executeTakeFirstOrThrow.mockResolvedValueOnce({
        id: 1,
        fromNodeId: 1,
        targetNodeId: 2,
        clientId: 'operator-client',
        clientSecret: Buffer.from('operator-secret').toString('base64'),
        credentialsSource: 'external',
        status: 'accepted',
        createdAt: new Date(),
        updatedAt: new Date(),
        expiresAt: new Date(),
      });

      const result = await connectionService.createInvitation(adminUserContext, 1, {
        targetNodeId: 2,
        clientId: 'operator-client',
        clientSecret: 'operator-secret',
      });

      expect(dbMocks.queryChain.values).toHaveBeenCalledWith(
        expect.objectContaining({
          clientId: 'operator-client',
          clientSecret: Buffer.from('operator-secret').toString('base64'),
          credentialsSource: 'external',
          status: 'accepted',
          expiresAt: expect.any(Date),
        })
      );
      expect(emailService.sendConnectionRequestEmail).not.toHaveBeenCalled();
      expect(result.status).toBe('accepted');
      expect(result.credentialsSource).toBe('external');
      expect(result.hasCredentials).toBe(true);
      expect(result).not.toHaveProperty('clientSecret');
    });
  });

  describe('listInvitations', () => {
    it('should throw ForbiddenError if user does not have permission', async () => {
      nodeService.get.mockResolvedValueOnce({
        id: 1,
        organizationId: 2, // Different org
        name: 'Node 1',
        type: 'internal',
        apiUrl: 'http://example.com',
        status: 'active',
        createdAt: new Date(),
        updatedAt: new Date(),
      } as any);

      await expect(
        connectionService.listInvitations(adminUserContext, 1, ListQuery.default())
      ).rejects.toThrow(ForbiddenError);
    });

    it('should return list of pending invitations', async () => {
      nodeService.get.mockResolvedValueOnce({
        id: 1,
        organizationId: 1,
        name: 'Node 1',
        type: 'internal',
        apiUrl: 'http://example.com',
        status: 'active',
        createdAt: new Date(),
        updatedAt: new Date(),
      } as any);

      const mockInvitations = [
        {
          id: 1,
          fromNodeId: 2,
          targetNodeId: 1,
          clientId: 'client-1',
          clientSecret: 'secret-1',
          status: 'pending',
          createdAt: new Date(),
          updatedAt: new Date(),
          expiresAt: null,
        },
      ];

      dbMocks.executors.executeTakeFirstOrThrow.mockResolvedValueOnce({ total: 1 });
      dbMocks.executors.execute.mockResolvedValueOnce(mockInvitations);

      const result = await connectionService.listInvitations(
        adminUserContext,
        1,
        ListQuery.default()
      );

      // The stored secret is replaced by a hasCredentials flag
      const { clientSecret, ...expected } = mockInvitations[0];
      expect(result.data).toEqual([{ ...expected, hasCredentials: true }]);
      expect(result.data[0]).not.toHaveProperty('clientSecret');
      expect(result.pagination.total).toBe(1);
    });
  });

  describe('acceptInvitation', () => {
    it('should throw NotFoundError if invitation not found', async () => {
      dbMocks.executors.executeTakeFirst.mockResolvedValueOnce(null);

      await expect(connectionService.acceptInvitation(adminUserContext, 999)).rejects.toThrow(
        NotFoundError
      );
    });

    it('should throw ForbiddenError if user does not have permission', async () => {
      dbMocks.executors.executeTakeFirst.mockResolvedValueOnce({
        id: 1,
        fromNodeId: 2,
        targetNodeId: 3,
        clientId: 'client-1',
        clientSecret: 'secret-1',
        status: 'pending',
      });

      nodeService.get.mockResolvedValueOnce({
        id: 3,
        organizationId: 2, // Different org
        name: 'Node 3',
        type: 'internal',
        apiUrl: 'http://example.com',
        status: 'active',
        createdAt: new Date(),
        updatedAt: new Date(),
      } as any);

      await expect(connectionService.acceptInvitation(adminUserContext, 1)).rejects.toThrow(
        ForbiddenError
      );
    });

    it('should accept invitation and return credentials', async () => {
      const mockInvitation = {
        id: 1,
        fromNodeId: 2,
        targetNodeId: 3,
        clientId: 'client-1',
        clientSecret: Buffer.from('secret-1').toString('base64'),
        credentialsSource: 'generated',
        status: 'pending',
      };

      dbMocks.executors.executeTakeFirst.mockResolvedValueOnce(mockInvitation);

      nodeService.get.mockResolvedValueOnce({
        id: 3,
        organizationId: 1,
        name: 'Node 3',
        type: 'internal',
        apiUrl: 'http://example.com',
        status: 'active',
        createdAt: new Date(),
        updatedAt: new Date(),
      } as any);
      // fromNode fetched via getById for logging + email
      nodeService.getById.mockResolvedValueOnce({
        id: 2,
        organizationId: 2,
        organizationName: 'Org 2',
        name: 'Node 2',
        type: 'internal',
        apiUrl: 'http://example2.com',
        status: 'active',
        createdAt: new Date(),
        updatedAt: new Date(),
      } as any);

      // DB update, then from-org admin query (empty — no emails sent)
      dbMocks.executors.execute
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce([]);

      const result = await connectionService.acceptInvitation(adminUserContext, 1);

      expect(result.connectionId).toBe(1);
      expect(result.clientId).toBe('client-1');
      expect(result.clientSecret).toBe('secret-1');
      expect(dbMocks.db.updateTable).toHaveBeenCalledWith('connections');
      
      // Verify activity logging
      expect(activityLogger.logNodeConnection).toHaveBeenCalledWith(
        3,
        2,
        'invitation_accepted',
        expect.objectContaining({
          connectionId: 1,
          fromNodeName: 'Node 2',
          targetNodeName: 'Node 3',
          organizationId: 1,
          userId: 1,
        })
      );
    });

    it('should not reveal operator-issued credentials on accept', async () => {
      dbMocks.executors.executeTakeFirst.mockResolvedValueOnce({
        id: 1,
        fromNodeId: 2,
        targetNodeId: 3,
        clientId: 'operator-client',
        clientSecret: Buffer.from('operator-secret').toString('base64'),
        credentialsSource: 'external',
        status: 'pending',
      });

      nodeService.get.mockResolvedValueOnce({
        id: 3,
        organizationId: 1,
        name: 'Node 3',
        type: 'external',
        apiUrl: 'http://external.example.com',
        status: 'active',
        createdAt: new Date(),
        updatedAt: new Date(),
      } as any);
      nodeService.getById.mockResolvedValueOnce({
        id: 2,
        organizationId: 2,
        organizationName: 'Org 2',
        name: 'Node 2',
        type: 'internal',
        apiUrl: 'http://example2.com',
        status: 'active',
        createdAt: new Date(),
        updatedAt: new Date(),
      } as any);

      dbMocks.executors.execute
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce([]);

      const result = await connectionService.acceptInvitation(adminUserContext, 1);

      expect(result.connectionId).toBe(1);
      expect(result.credentialsSource).toBe('external');
      expect(result.clientId).toBeUndefined();
      expect(result.clientSecret).toBeUndefined();
    });
  });

  describe('rejectInvitation', () => {
    it('should throw NotFoundError if invitation not found', async () => {
      dbMocks.executors.executeTakeFirst.mockResolvedValueOnce(null);

      await expect(connectionService.rejectInvitation(adminUserContext, 999)).rejects.toThrow(
        NotFoundError
      );
    });

    it('should reject invitation successfully', async () => {
      dbMocks.executors.executeTakeFirst.mockResolvedValueOnce({
        id: 1,
        fromNodeId: 2,
        targetNodeId: 3,
        clientId: 'client-1',
        clientSecret: 'secret-1',
        status: 'pending',
      });

      // targetNode fetched via get(), fromNode via getById() for logging
      nodeService.get.mockResolvedValueOnce({
        id: 3,
        organizationId: 1,
        name: 'Node 3',
        type: 'internal',
        apiUrl: 'http://example.com',
        status: 'active',
        createdAt: new Date(),
        updatedAt: new Date(),
      } as any);
      nodeService.getById.mockResolvedValueOnce({
        id: 2,
        organizationId: 2,
        name: 'Node 2',
        type: 'internal',
        apiUrl: 'http://example2.com',
        status: 'active',
        createdAt: new Date(),
        updatedAt: new Date(),
      } as any);

      dbMocks.executors.execute.mockResolvedValueOnce(undefined);

      await connectionService.rejectInvitation(adminUserContext, 1);

      expect(dbMocks.db.updateTable).toHaveBeenCalledWith('connections');
      expect(dbMocks.queryChain.set).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'rejected' })
      );
      
      // Verify activity logging
      expect(activityLogger.logNodeConnection).toHaveBeenCalledWith(
        3,
        2,
        'invitation_rejected',
        expect.objectContaining({
          connectionId: 1,
          fromNodeName: 'Node 2',
          targetNodeName: 'Node 3',
          organizationId: 1,
          userId: 1,
        })
      );
    });
  });

  describe('listConnections', () => {
    it('should return list of accepted connections', async () => {
      nodeService.get.mockResolvedValueOnce({
        id: 1,
        organizationId: 1,
        name: 'Node 1',
        type: 'internal',
        apiUrl: 'http://example.com',
        status: 'active',
        createdAt: new Date(),
        updatedAt: new Date(),
      } as any);

      const mockConnections = [
        {
          id: 1,
          fromNodeId: 1,
          targetNodeId: 2,
          clientId: 'client-1',
          clientSecret: 'secret-1',
          status: 'accepted',
          createdAt: new Date(),
          updatedAt: new Date(),
          expiresAt: new Date(),
        },
      ];

      dbMocks.executors.executeTakeFirstOrThrow.mockResolvedValueOnce({ total: 1 });
      dbMocks.executors.execute.mockResolvedValueOnce(mockConnections);

      const result = await connectionService.listConnections(
        adminUserContext,
        1,
        ListQuery.default()
      );

      // The stored secret is replaced by a hasCredentials flag
      const { clientSecret, ...expected } = mockConnections[0];
      expect(result.data).toEqual([{ ...expected, hasCredentials: true }]);
      expect(result.data[0]).not.toHaveProperty('clientSecret');
      expect(result.pagination.total).toBe(1);
    });
  });

  describe('removeConnection', () => {
    it('should throw NotFoundError if connection not found', async () => {
      dbMocks.executors.executeTakeFirst.mockResolvedValueOnce(null);

      await expect(connectionService.removeConnection(adminUserContext, 999)).rejects.toThrow(
        NotFoundError
      );
    });

    it('should throw ForbiddenError if user does not have permission', async () => {
      dbMocks.executors.executeTakeFirst.mockResolvedValueOnce({
        id: 1,
        fromNodeId: 2,
        targetNodeId: 3,
      });

      // Both nodes fetched via getById
      nodeService.getById
        .mockResolvedValueOnce({
          id: 2,
          organizationId: 2, // Neither matches admin's org (1)
          name: 'Node 2',
          type: 'internal',
          apiUrl: 'http://example.com',
          status: 'active',
          createdAt: new Date(),
          updatedAt: new Date(),
        } as any)
        .mockResolvedValueOnce({
          id: 3,
          organizationId: 3,
          name: 'Node 3',
          type: 'internal',
          apiUrl: 'http://example2.com',
          status: 'active',
          createdAt: new Date(),
          updatedAt: new Date(),
        } as any);

      await expect(connectionService.removeConnection(adminUserContext, 1)).rejects.toThrow(
        ForbiddenError
      );
    });

    it('should remove connection successfully', async () => {
      dbMocks.executors.executeTakeFirst.mockResolvedValueOnce({
        id: 1,
        fromNodeId: 2,
        targetNodeId: 3,
      });

      // Both nodes fetched via getById
      nodeService.getById
        .mockResolvedValueOnce({
          id: 2,
          organizationId: 1, // fromNode is in admin's org → has access
          name: 'Node 2',
          type: 'internal',
          apiUrl: 'http://example.com',
          status: 'active',
          createdAt: new Date(),
          updatedAt: new Date(),
        } as any)
        .mockResolvedValueOnce({
          id: 3,
          organizationId: 2,
          name: 'Node 3',
          type: 'internal',
          apiUrl: 'http://example2.com',
          status: 'active',
          createdAt: new Date(),
          updatedAt: new Date(),
        } as any);

      dbMocks.executors.execute.mockResolvedValueOnce(undefined);

      await connectionService.removeConnection(adminUserContext, 1);

      expect(dbMocks.db.deleteFrom).toHaveBeenCalledWith('connections');
      
      // Verify activity logging
      expect(activityLogger.logNodeConnection).toHaveBeenCalledWith(
        2,
        3,
        'connection_removed',
        expect.objectContaining({
          connectionId: 1,
          fromNodeName: 'Node 2',
          targetNodeName: 'Node 3',
          organizationId: 1,
          userId: 1,
        })
      );
    });
  });

  describe('rotateCredentials', () => {
    it('should throw NotFoundError if connection not found', async () => {
      dbMocks.executors.executeTakeFirst.mockResolvedValueOnce(null);

      await expect(connectionService.rotateCredentials(adminUserContext, 999)).rejects.toThrow(
        NotFoundError
      );
    });

    it('should rotate credentials successfully', async () => {
      dbMocks.executors.executeTakeFirst.mockResolvedValueOnce({
        id: 1,
        fromNodeId: 2,
        targetNodeId: 3,
        clientId: 'old-client-id',
        clientSecret: 'old-secret',
        credentialsSource: 'generated',
        status: 'accepted',
      });

      nodeService.get.mockResolvedValueOnce({
        id: 2,
        organizationId: 1,
        name: 'Node 2',
        type: 'internal',
        apiUrl: 'http://example.com',
        status: 'active',
        createdAt: new Date(),
        updatedAt: new Date(),
      } as any);

      dbMocks.executors.execute.mockResolvedValueOnce(undefined);

      const result = await connectionService.rotateCredentials(adminUserContext, 1);

      expect(result.connectionId).toBe(1);
      expect(result.clientId).toBeTruthy();
      expect(result.clientSecret).toBeTruthy();
      expect(result.clientId).not.toBe('old-client-id');
      expect(dbMocks.db.updateTable).toHaveBeenCalledWith('connections');
    });

    it('should refuse to rotate operator-issued credentials', async () => {
      dbMocks.executors.executeTakeFirst.mockResolvedValueOnce({
        id: 1,
        fromNodeId: 2,
        targetNodeId: 3,
        clientId: 'operator-client',
        clientSecret: 'operator-secret',
        credentialsSource: 'external',
        status: 'accepted',
      });

      nodeService.get.mockResolvedValueOnce({
        id: 2,
        organizationId: 1,
        name: 'Node 2',
        type: 'internal',
        apiUrl: 'http://example.com',
        status: 'active',
        createdAt: new Date(),
        updatedAt: new Date(),
      } as any);

      await expect(
        connectionService.rotateCredentials(adminUserContext, 1)
      ).rejects.toThrow(BadRequestError);
    });
  });

  describe('getCredentials', () => {
    it('should throw NotFoundError if connection not found', async () => {
      dbMocks.executors.executeTakeFirst.mockResolvedValueOnce(null);

      await expect(connectionService.getCredentials(adminUserContext, 999)).rejects.toThrow(
        NotFoundError
      );
    });

    it('should return the credentials without the secret', async () => {
      const mockConnection = {
        id: 1,
        fromNodeId: 2,
        targetNodeId: 3,
        clientId: 'client-1',
        clientSecret: Buffer.from('secret-1').toString('base64'),
        credentialsSource: 'generated',
        status: 'accepted',
      };

      dbMocks.executors.executeTakeFirst.mockResolvedValueOnce(mockConnection);

      nodeService.get.mockResolvedValueOnce({
        id: 2,
        organizationId: 1,
        name: 'Node 2',
        type: 'internal',
        apiUrl: 'http://example.com',
        status: 'active',
        createdAt: new Date(),
        updatedAt: new Date(),
      } as any);

      const result = await connectionService.getCredentials(adminUserContext, 1);

      expect(result.connectionId).toBe(1);
      expect(result.clientId).toBe('client-1');
      expect(result.hasClientSecret).toBe(true);
      expect(result.credentialsSource).toBe('generated');
      expect(result).not.toHaveProperty('clientSecret');
    });
  });

  describe('updateCredentials', () => {
    const externalConnection = {
      id: 1,
      fromNodeId: 2,
      targetNodeId: 3,
      clientId: 'operator-client',
      clientSecret: Buffer.from('operator-secret').toString('base64'),
      credentialsSource: 'external',
      status: 'accepted',
    };

    const ownFromNode = {
      id: 2,
      organizationId: 1,
      name: 'Node 2',
      type: 'internal',
      apiUrl: 'http://example.com',
      status: 'active',
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    it('should throw NotFoundError if connection not found', async () => {
      dbMocks.executors.executeTakeFirst.mockResolvedValueOnce(null);

      await expect(
        connectionService.updateCredentials(adminUserContext, 999, {
          clientId: 'a',
          clientSecret: 'b',
        })
      ).rejects.toThrow(NotFoundError);
    });

    it('should throw ForbiddenError if user does not own the from node', async () => {
      dbMocks.executors.executeTakeFirst.mockResolvedValueOnce(externalConnection);
      nodeService.get.mockResolvedValueOnce({ ...ownFromNode, organizationId: 2 } as any);

      await expect(
        connectionService.updateCredentials(adminUserContext, 1, {
          clientId: 'a',
          clientSecret: 'b',
        })
      ).rejects.toThrow(ForbiddenError);
    });

    it('should reject directory-issued credentials', async () => {
      dbMocks.executors.executeTakeFirst.mockResolvedValueOnce({
        ...externalConnection,
        credentialsSource: 'generated',
      });
      nodeService.get.mockResolvedValueOnce(ownFromNode as any);

      await expect(
        connectionService.updateCredentials(adminUserContext, 1, {
          clientId: 'a',
          clientSecret: 'b',
        })
      ).rejects.toThrow(BadRequestError);
    });

    it('should require a client ID', async () => {
      dbMocks.executors.executeTakeFirst.mockResolvedValueOnce(externalConnection);
      nodeService.get.mockResolvedValueOnce(ownFromNode as any);

      await expect(
        connectionService.updateCredentials(adminUserContext, 1, { clientSecret: 'b' })
      ).rejects.toThrow(BadRequestError);
    });

    it('should store the new credentials encrypted', async () => {
      dbMocks.executors.executeTakeFirst.mockResolvedValueOnce(externalConnection);
      nodeService.get.mockResolvedValueOnce(ownFromNode as any);
      dbMocks.executors.executeTakeFirstOrThrow.mockResolvedValueOnce({
        ...externalConnection,
        clientId: 'new-client',
        clientSecret: Buffer.from('new-secret').toString('base64'),
      });

      const result = await connectionService.updateCredentials(adminUserContext, 1, {
        clientId: 'new-client',
        clientSecret: 'new-secret',
      });

      expect(dbMocks.db.updateTable).toHaveBeenCalledWith('connections');
      expect(dbMocks.queryChain.set).toHaveBeenCalledWith(
        expect.objectContaining({
          clientId: 'new-client',
          clientSecret: Buffer.from('new-secret').toString('base64'),
        })
      );
      expect(result.clientId).toBe('new-client');
      expect(result.hasClientSecret).toBe(true);
      expect(result.credentialsSource).toBe('external');
    });

    it('should keep the stored secret when none is supplied', async () => {
      dbMocks.executors.executeTakeFirst.mockResolvedValueOnce(externalConnection);
      nodeService.get.mockResolvedValueOnce(ownFromNode as any);
      dbMocks.executors.executeTakeFirstOrThrow.mockResolvedValueOnce({
        ...externalConnection,
        clientId: 'new-client',
      });

      await connectionService.updateCredentials(adminUserContext, 1, {
        clientId: 'new-client',
        clientSecret: '',
      });

      expect(dbMocks.queryChain.set).toHaveBeenCalledWith(
        expect.not.objectContaining({ clientSecret: expect.anything() })
      );
    });
  });
});
