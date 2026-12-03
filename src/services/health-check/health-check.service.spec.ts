import { $Enums, InboxAgentRegistrationStatus } from '@prisma/client';
import { lookup } from 'node:dns/promises';
import { prisma } from '@/utils/db';
import { healthCheckService } from './health-check.service';

jest.mock('node:dns/promises', () => ({
  lookup: jest.fn(),
}));

describe('healthCheckService', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    global.fetch = jest.fn();
    (lookup as jest.Mock).mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
    ]);
  });

  describe('checkAndVerifyEndpoint', () => {
    const mockUrl = 'http://test.com';
    const mockIdentifier = 'test-id';
    const mockRegistryId = 'registry-id';

    it('should return Offline status when endpoint is not reachable', async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: false,
      });

      const result = await healthCheckService.checkAndVerifyEndpoint({
        api_url: mockUrl,
      });
      expect(result.status).toBe($Enums.Status.Offline);
    });

    it('should return Online status when decentralized verification succeeds', async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: true,
        json: () =>
          Promise.resolve({
            agentIdentifier: `${mockRegistryId}${mockIdentifier}`,
            type: 'Web3CardanoV1',
          }),
      });

      const result = await healthCheckService.checkAndVerifyEndpoint({
        api_url: mockUrl,
      });

      expect(result.status).toBe($Enums.Status.Online);
      expect(result.returnedAgentIdentifier).toBe(
        `${mockRegistryId}${mockIdentifier}`
      );
      expect(global.fetch).toHaveBeenCalledWith(
        `${mockUrl}/availability`,
        expect.objectContaining({
          redirect: 'manual',
        })
      );
    });

    it('should return Invalid status when decentralized verification fails', async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: true,
        json: () =>
          Promise.resolve({
            identifier: 'wrong-id',
            registry: mockRegistryId,
            type: 'Web3CardanoV1',
          }),
      });

      const result = await healthCheckService.checkAndVerifyEndpoint({
        api_url: mockUrl,
      });

      expect(result.status).toBe($Enums.Status.Invalid);
      expect(result.returnedAgentIdentifier).toBe(null);
    });

    it('should return Invalid status when endpoint resolves to a blocked private address', async () => {
      (lookup as jest.Mock).mockResolvedValueOnce([
        { address: '10.0.0.5', family: 4 },
      ]);

      const result = await healthCheckService.checkAndVerifyEndpoint({
        api_url: mockUrl,
      });

      expect(result.status).toBe($Enums.Status.Invalid);
      expect(global.fetch).not.toHaveBeenCalled();
    });

    it('should return Offline status when hostname resolution fails', async () => {
      (lookup as jest.Mock).mockRejectedValueOnce(new Error('dns failed'));

      const result = await healthCheckService.checkAndVerifyEndpoint({
        api_url: mockUrl,
      });

      expect(result.status).toBe($Enums.Status.Offline);
      expect(global.fetch).not.toHaveBeenCalled();
    });
  });
});

describe('checkAndVerifyRegistryEntry', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    global.fetch = jest.fn();
  });

  it('should return existing status if lastUptimeCheck is newer than minHealthCheckDate', async () => {
    const mockRegistryEntry = {
      assetIdentifier: 'test-id',
      lastUptimeCheck: new Date(Date.now() - 200),
      apiBaseUrl: 'http://test.com',
      status: $Enums.Status.Online,
      RegistrySource: {
        policyId: 'registry-id',
      },
    };
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: false,
    });
    const minHealthCheckDate = new Date(Date.now() - 1000);
    mockRegistryEntry.lastUptimeCheck = new Date();

    const result = await healthCheckService.checkAndVerifyRegistryEntry({
      registryEntry: mockRegistryEntry,
      minHealthCheckDate,
    });

    expect(result).toBe(mockRegistryEntry.status);
  });

  it('should check endpoint if lastUptimeCheck is older than minHealthCheckDate', async () => {
    const minHealthCheckDate = new Date();
    const mockRegistryEntry = {
      assetIdentifier: 'registry-assetname',
      lastUptimeCheck: new Date(Date.now() - 200),
      apiBaseUrl: 'http://test.com',
      status: $Enums.Status.Offline,
      RegistrySource: {
        policyId: 'registry',
      },
    };
    mockRegistryEntry.lastUptimeCheck = new Date(Date.now() - 1000);

    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      json: () =>
        Promise.resolve({
          agentIdentifier: 'registry-assetname',
          type: 'Web3CardanoV1',
        }),
    });

    const result = await healthCheckService.checkAndVerifyRegistryEntry({
      registryEntry: mockRegistryEntry,
      minHealthCheckDate,
    });

    expect(result).toBe($Enums.Status.Online);
  });

  it('should not check endpoint if minHealthCheckDate is undefined', async () => {
    const mockRegistryEntry = {
      assetIdentifier: 'test-id',
      lastUptimeCheck: new Date(Date.now() - 200),
      apiBaseUrl: 'http://test.com',
      status: $Enums.Status.Online,
      RegistrySource: {
        policyId: 'registry-id',
      },
    };
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: false,
    });

    const result = await healthCheckService.checkAndVerifyRegistryEntry({
      registryEntry: mockRegistryEntry,
      minHealthCheckDate: undefined,
    });

    expect(result).toBe($Enums.Status.Online);
  });

  it('should return Offline status when endpoint check fails', async () => {
    const mockRegistryEntry = {
      assetIdentifier: 'test-id',
      lastUptimeCheck: new Date(Date.now() - 200),
      apiBaseUrl: 'http://test.com',
      status: $Enums.Status.Online,
      RegistrySource: {
        policyId: 'registry-id',
      },
    };
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: false,
    });

    const result = await healthCheckService.checkAndVerifyRegistryEntry({
      registryEntry: mockRegistryEntry,
      minHealthCheckDate: new Date(),
    });

    expect(result).toBe($Enums.Status.Offline);
  });
});

describe('checkAndVerifyInboxAgentRegistration', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    global.fetch = jest.fn();
  });

  it('should keep inbox agent registration pending when the slug is not yet public', async () => {
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: false,
      status: 404,
      text: () => Promise.resolve('Inbox slug not found'),
    });

    const result =
      await healthCheckService.checkAndVerifyInboxAgentRegistration({
        inboxAgentRegistration: {
          assetIdentifier: 'asset-123',
          agentSlug: 'inbox-agent',
          RegistrySource: {
            network: $Enums.Network.Preprod,
          },
        },
      });

    expect(result).toEqual({
      status: InboxAgentRegistrationStatus.Pending,
      preserveExistingVerificationData: false,
      verificationData: {
        linkedEmail: null,
        encryptionPublicKey: null,
        encryptionKeyVersion: null,
        signingPublicKey: null,
        signingKeyVersion: null,
      },
    });
    expect(global.fetch).toHaveBeenCalledWith(
      'https://agentmessenger-dev-x92rn.ondigitalocean.app/inbox-agent/public',
      expect.objectContaining({
        headers: {
          Accept: 'application/json',
        },
        redirect: 'manual',
      })
    );
  });

  it('should verify inbox agent registration and capture verification-derived fields', async () => {
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      json: () =>
        Promise.resolve({
          registration: {
            agentIdentifier: 'asset-123',
            linkedEmail: 'agent@example.com',
            encryptionPublicKey: 'encryption_public_key',
            encryptionKeyVersion: 'enc-v1',
            signingPublicKey: 'signing_public_key',
            signingKeyVersion: 'sig-v1',
          },
        }),
    });

    const result =
      await healthCheckService.checkAndVerifyInboxAgentRegistration({
        inboxAgentRegistration: {
          assetIdentifier: 'asset-123',
          agentSlug: 'inbox-agent',
          RegistrySource: {
            network: $Enums.Network.Preprod,
          },
        },
      });

    expect(result).toEqual({
      status: InboxAgentRegistrationStatus.Verified,
      preserveExistingVerificationData: false,
      verificationData: {
        linkedEmail: 'agent@example.com',
        encryptionPublicKey: 'encryption_public_key',
        encryptionKeyVersion: 'enc-v1',
        signingPublicKey: 'signing_public_key',
        signingKeyVersion: 'sig-v1',
      },
    });
  });

  it('should store missing optional verification fields as null', async () => {
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      json: () =>
        Promise.resolve({
          agentIdentifier: 'asset-123',
          signingPublicKey: 'signing_public_key',
        }),
    });

    const result =
      await healthCheckService.checkAndVerifyInboxAgentRegistration({
        inboxAgentRegistration: {
          assetIdentifier: 'asset-123',
          agentSlug: 'inbox-agent',
          RegistrySource: {
            network: $Enums.Network.Preprod,
          },
        },
      });

    expect(result).toEqual({
      status: InboxAgentRegistrationStatus.Verified,
      preserveExistingVerificationData: false,
      verificationData: {
        linkedEmail: null,
        encryptionPublicKey: null,
        encryptionKeyVersion: null,
        signingPublicKey: 'signing_public_key',
        signingKeyVersion: null,
      },
    });
  });

  it('should use the mainnet inbox base url for non-preprod registrations', async () => {
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: false,
      status: 404,
      text: () => Promise.resolve('Inbox slug not found'),
    });

    const result =
      await healthCheckService.checkAndVerifyInboxAgentRegistration({
        inboxAgentRegistration: {
          assetIdentifier: 'asset-123',
          agentSlug: 'mainnet-agent',
          RegistrySource: {
            network: $Enums.Network.Mainnet,
          },
        },
      });

    expect(result.status).toBe(InboxAgentRegistrationStatus.Pending);
    expect(global.fetch).toHaveBeenCalledWith(
      'https://app.agentmessenger.io/mainnet-agent/public',
      expect.objectContaining({
        headers: {
          Accept: 'application/json',
        },
        redirect: 'manual',
      })
    );
  });

  it('should use providerUrl as the primary inbox verification base url when present', async () => {
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: false,
      status: 404,
      text: () => Promise.resolve('Inbox slug not found'),
    });

    const result =
      await healthCheckService.checkAndVerifyInboxAgentRegistration({
        inboxAgentRegistration: {
          assetIdentifier: 'asset-123',
          agentSlug: 'custom-agent',
          providerUrl: 'https://provider.example.com/base',
          RegistrySource: {
            network: $Enums.Network.Preprod,
          },
        },
      });

    expect(result.status).toBe(InboxAgentRegistrationStatus.Pending);
    expect(global.fetch).toHaveBeenCalledWith(
      'https://provider.example.com/base/custom-agent/public',
      expect.objectContaining({
        headers: {
          Accept: 'application/json',
        },
        redirect: 'manual',
      })
    );
  });

  it('should not fetch inbox verification data from blocked provider urls', async () => {
    const result =
      await healthCheckService.checkAndVerifyInboxAgentRegistration({
        inboxAgentRegistration: {
          assetIdentifier: 'asset-123',
          agentSlug: 'custom-agent',
          providerUrl: 'http://127.0.0.1',
          RegistrySource: {
            network: $Enums.Network.Preprod,
          },
        },
        currentStatus: InboxAgentRegistrationStatus.Verified,
      });

    expect(result).toEqual({
      status: InboxAgentRegistrationStatus.Verified,
      preserveExistingVerificationData: true,
      verificationData: {
        linkedEmail: null,
        encryptionPublicKey: null,
        encryptionKeyVersion: null,
        signingPublicKey: null,
        signingKeyVersion: null,
      },
    });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('should verify inbox agent registration when a nested masumiAgentIdentifier matches assetIdentifier', async () => {
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      json: () =>
        Promise.resolve({
          registration: {
            masumiAgentIdentifier: 'asset-123',
          },
        }),
    });

    const result =
      await healthCheckService.checkAndVerifyInboxAgentRegistration({
        inboxAgentRegistration: {
          assetIdentifier: 'asset-123',
          agentSlug: 'inbox-agent',
          RegistrySource: {
            network: $Enums.Network.Preprod,
          },
        },
      });

    expect(result).toEqual({
      status: InboxAgentRegistrationStatus.Verified,
      preserveExistingVerificationData: false,
      verificationData: {
        linkedEmail: null,
        encryptionPublicKey: null,
        encryptionKeyVersion: null,
        signingPublicKey: null,
        signingKeyVersion: null,
      },
    });
  });

  it('should invalidate inbox agent registration and clear verification-derived fields when a different agent identifier is returned', async () => {
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      json: () =>
        Promise.resolve({
          registration: {
            agentIdentifier: 'asset-999',
            linkedEmail: 'wrong@example.com',
            signingPublicKey: 'wrong_key',
          },
        }),
    });

    const result =
      await healthCheckService.checkAndVerifyInboxAgentRegistration({
        inboxAgentRegistration: {
          assetIdentifier: 'asset-123',
          agentSlug: 'inbox-agent',
          RegistrySource: {
            network: $Enums.Network.Preprod,
          },
        },
      });

    expect(result).toEqual({
      status: InboxAgentRegistrationStatus.Invalid,
      preserveExistingVerificationData: false,
      verificationData: {
        linkedEmail: null,
        encryptionPublicKey: null,
        encryptionKeyVersion: null,
        signingPublicKey: null,
        signingKeyVersion: null,
      },
    });
  });

  it('should keep inbox agent registration pending and clear verification-derived fields when the payload has no identifier keys', async () => {
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      json: () =>
        Promise.resolve({
          linkedEmail: 'agent@example.com',
          signingPublicKey: 'signing_public_key',
        }),
    });

    const result =
      await healthCheckService.checkAndVerifyInboxAgentRegistration({
        inboxAgentRegistration: {
          assetIdentifier: 'asset-123',
          agentSlug: 'inbox-agent',
          RegistrySource: {
            network: $Enums.Network.Preprod,
          },
        },
      });

    expect(result).toEqual({
      status: InboxAgentRegistrationStatus.Pending,
      preserveExistingVerificationData: false,
      verificationData: {
        linkedEmail: null,
        encryptionPublicKey: null,
        encryptionKeyVersion: null,
        signingPublicKey: null,
        signingKeyVersion: null,
      },
    });
  });

  it('should preserve verified status and existing verification data on transient endpoint failure', async () => {
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: false,
      status: 500,
      text: () => Promise.resolve('temporary failure'),
    });

    const result =
      await healthCheckService.checkAndVerifyInboxAgentRegistration({
        inboxAgentRegistration: {
          assetIdentifier: 'asset-123',
          agentSlug: 'inbox-agent',
          RegistrySource: {
            network: $Enums.Network.Preprod,
          },
        },
        currentStatus: InboxAgentRegistrationStatus.Verified,
      });

    expect(result).toEqual({
      status: InboxAgentRegistrationStatus.Verified,
      preserveExistingVerificationData: true,
      verificationData: {
        linkedEmail: null,
        encryptionPublicKey: null,
        encryptionKeyVersion: null,
        signingPublicKey: null,
        signingKeyVersion: null,
      },
    });
  });

  it('should preserve invalid status and existing verification data on network lookup failure', async () => {
    (global.fetch as jest.Mock).mockRejectedValueOnce(
      new Error('network down')
    );

    const result =
      await healthCheckService.checkAndVerifyInboxAgentRegistration({
        inboxAgentRegistration: {
          assetIdentifier: 'asset-123',
          agentSlug: 'inbox-agent',
          RegistrySource: {
            network: $Enums.Network.Preprod,
          },
        },
        currentStatus: InboxAgentRegistrationStatus.Invalid,
      });

    expect(result).toEqual({
      status: InboxAgentRegistrationStatus.Invalid,
      preserveExistingVerificationData: true,
      verificationData: {
        linkedEmail: null,
        encryptionPublicKey: null,
        encryptionKeyVersion: null,
        signingPublicKey: null,
        signingKeyVersion: null,
      },
    });
  });
});

describe('checkVerifyAndUpdateInboxAgentRegistrations', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    global.fetch = jest.fn();
  });

  it('does not reuse inbox lookup results across different provider urls', async () => {
    (global.fetch as jest.Mock)
      .mockResolvedValueOnce({
        ok: true,
        json: () =>
          Promise.resolve({
            agentIdentifier: 'asset-123',
          }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: () =>
          Promise.resolve({
            agentIdentifier: 'asset-456',
          }),
      });

    const updateSpy = jest
      .spyOn(prisma.inboxAgentRegistration, 'update')
      .mockResolvedValue({} as never);

    await healthCheckService.checkVerifyAndUpdateInboxAgentRegistrations({
      inboxAgentRegistrations: [
        {
          id: 'registration-1',
          assetIdentifier: 'asset-123',
          agentSlug: 'shared-agent',
          providerUrl: 'https://provider-a.example.com',
          status: InboxAgentRegistrationStatus.Pending,
          RegistrySource: {
            id: 'source-1',
            network: $Enums.Network.Preprod,
            url: null,
            policyId: 'policy-id',
            registrySourceConfigId: 'config-1',
            createdAt: new Date(0),
            updatedAt: new Date(0),
            note: null,
            lastTxId: null,
            lastCheckedPage: 1,
          },
          createdAt: new Date(0),
          updatedAt: new Date(0),
          statusUpdatedAt: new Date(0),
          name: 'Agent A',
          description: null,
          linkedEmail: null,
          encryptionPublicKey: null,
          encryptionKeyVersion: null,
          signingPublicKey: null,
          signingKeyVersion: null,
          metadataVersion: 1,
          registrySourceId: 'source-1',
        },
        {
          id: 'registration-2',
          assetIdentifier: 'asset-456',
          agentSlug: 'shared-agent',
          providerUrl: 'https://provider-b.example.com',
          status: InboxAgentRegistrationStatus.Pending,
          RegistrySource: {
            id: 'source-1',
            network: $Enums.Network.Preprod,
            url: null,
            policyId: 'policy-id',
            registrySourceConfigId: 'config-1',
            createdAt: new Date(0),
            updatedAt: new Date(0),
            note: null,
            lastTxId: null,
            lastCheckedPage: 1,
          },
          createdAt: new Date(0),
          updatedAt: new Date(0),
          statusUpdatedAt: new Date(0),
          name: 'Agent B',
          description: null,
          linkedEmail: null,
          encryptionPublicKey: null,
          encryptionKeyVersion: null,
          signingPublicKey: null,
          signingKeyVersion: null,
          metadataVersion: 1,
          registrySourceId: 'source-1',
        },
      ],
    });

    expect(global.fetch).toHaveBeenNthCalledWith(
      1,
      'https://provider-a.example.com/shared-agent/public',
      expect.any(Object)
    );
    expect(global.fetch).toHaveBeenNthCalledWith(
      2,
      'https://provider-b.example.com/shared-agent/public',
      expect.any(Object)
    );
    expect(updateSpy).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        where: { id: 'registration-1' },
        data: expect.objectContaining({
          status: InboxAgentRegistrationStatus.Verified,
        }),
      })
    );
    expect(updateSpy).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        where: { id: 'registration-2' },
        data: expect.objectContaining({
          status: InboxAgentRegistrationStatus.Verified,
        }),
      })
    );
  });
});

describe('checkVerifyAndUpdateRegistryEntries', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    global.fetch = jest.fn();
  });

  it('leaves Deregistered entries untouched and keeps input order', async () => {
    const updateSpy = jest
      .spyOn(prisma.registryEntry, 'update')
      .mockResolvedValue({} as never);
    const createEventsSpy = jest
      .spyOn(prisma.healthCheckEvent, 'createMany')
      .mockResolvedValue({ count: 0 });
    const deregistered = {
      id: 'entry-1',
      status: $Enums.Status.Deregistered,
      apiBaseUrl: 'https://agent.example.com',
      type: 'Standard',
      assetIdentifier: 'asset-1',
      RegistrySource: { policyId: 'policy-id' },
    };

    const result = await healthCheckService.checkVerifyAndUpdateRegistryEntries(
      {
        registryEntries: [deregistered] as never,
        minHealthCheckDate: new Date(),
        trigger: 'Request',
      }
    );

    expect(result).toEqual([deregistered]);
    expect(createEventsSpy).not.toHaveBeenCalled();
    expect(global.fetch).not.toHaveBeenCalled();
    expect(updateSpy).not.toHaveBeenCalled();
  });
});

describe('checkVerifyAndUpdateRegistryEntries uptime tracking', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (lookup as jest.Mock).mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
    ]);
  });

  it('records one event per check and weighs the held status by time', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({ type: 'masumi-agent', agentIdentifier: 'asset-1' }),
    });
    const lastUptimeCheck = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    jest
      .spyOn(prisma.registryEntry, 'findUnique')
      .mockResolvedValue({ id: 'entry-1', status: 'Online' } as never);
    // Stored state, read at write time (not the snapshot passed in).
    jest.spyOn(prisma.registryEntry, 'findFirst').mockResolvedValue({
      status: $Enums.Status.Offline,
      lastUptimeCheck,
      uptimeEwma: 1,
    } as never);
    const updateManySpy = jest
      .spyOn(prisma.registryEntry, 'updateMany')
      .mockResolvedValue({ count: 1 });
    const createEventsSpy = jest
      .spyOn(prisma.healthCheckEvent, 'createMany')
      .mockResolvedValue({ count: 1 });

    await healthCheckService.checkVerifyAndUpdateRegistryEntries({
      registryEntries: [
        {
          id: 'entry-1',
          status: $Enums.Status.Offline,
          lastUptimeCheck,
          uptimeEwma: 1,
          apiBaseUrl: 'https://agent.example.com',
          openApiSpecUrl: null,
          x402ResourcesUrl: null,
          A2A: null,
          type: 'Standard',
          assetIdentifier: 'asset-1',
          RegistrySource: { policyId: 'policy-id' },
        },
      ] as never,
      minHealthCheckDate: new Date(),
      trigger: 'Job',
    });

    const write = updateManySpy.mock.calls[0][0] as {
      where: object;
      data: { uptimeEwma: number };
    };
    // Offline held for one half-life: 1 decays to ~0.5.
    expect(write.data.uptimeEwma).toBeCloseTo(0.5, 3);
    // Compare-and-set on the state the value was computed from, and on the
    // metadata the probe checked.
    expect(write.where).toEqual({
      id: 'entry-1',
      lastUptimeCheck,
      status: { not: $Enums.Status.Deregistered },
      type: 'Standard',
      apiBaseUrl: 'https://agent.example.com',
      openApiSpecUrl: null,
      x402ResourcesUrl: null,
      A2A: { is: null },
    });
    expect(createEventsSpy).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          registryEntryId: 'entry-1',
          status: $Enums.Status.Online,
          trigger: 'Job',
        }),
      ],
    });
  });

  it('drops a probe result when a sync changed the entry during the probe', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({ type: 'masumi-agent', agentIdentifier: 'asset-1' }),
    });
    const lastUptimeCheck = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    jest
      .spyOn(prisma.registryEntry, 'findUnique')
      .mockResolvedValue({ id: 'entry-1', status: 'Online' } as never);
    // The sync wrote new metadata: no row matches the probed metadata.
    const findFirstSpy = jest
      .spyOn(prisma.registryEntry, 'findFirst')
      .mockResolvedValue(null);
    const updateManySpy = jest
      .spyOn(prisma.registryEntry, 'updateMany')
      .mockResolvedValue({ count: 1 });
    const createEventsSpy = jest
      .spyOn(prisma.healthCheckEvent, 'createMany')
      .mockResolvedValue({ count: 0 });

    await healthCheckService.checkVerifyAndUpdateRegistryEntries({
      registryEntries: [
        {
          id: 'entry-1',
          status: $Enums.Status.Offline,
          lastUptimeCheck,
          uptimeEwma: 1,
          apiBaseUrl: 'https://agent.example.com',
          openApiSpecUrl: null,
          x402ResourcesUrl: null,
          A2A: null,
          type: 'Standard',
          assetIdentifier: 'asset-1',
          RegistrySource: { policyId: 'policy-id' },
        },
      ] as never,
      minHealthCheckDate: new Date(),
      trigger: 'Job',
    });

    expect(findFirstSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: 'entry-1',
          type: 'Standard',
          apiBaseUrl: 'https://agent.example.com',
        }),
      })
    );
    expect(updateManySpy).not.toHaveBeenCalled();
    expect(createEventsSpy).not.toHaveBeenCalled();
  });

  it('still returns checked entries when recording events fails', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({ type: 'masumi-agent', agentIdentifier: 'asset-1' }),
    });
    jest
      .spyOn(prisma.registryEntry, 'findUnique')
      .mockResolvedValue({ id: 'entry-1', status: 'Online' } as never);
    jest.spyOn(prisma.registryEntry, 'findFirst').mockResolvedValue({
      status: $Enums.Status.Online,
      lastUptimeCheck: new Date(0),
      uptimeEwma: 1,
    } as never);
    jest
      .spyOn(prisma.registryEntry, 'updateMany')
      .mockResolvedValue({ count: 1 });
    jest
      .spyOn(prisma.healthCheckEvent, 'createMany')
      .mockRejectedValue(new Error('foreign key'));

    const result = await healthCheckService.checkVerifyAndUpdateRegistryEntries(
      {
        registryEntries: [
          {
            id: 'entry-1',
            status: $Enums.Status.Online,
            lastUptimeCheck: new Date(0),
            uptimeEwma: 1,
            apiBaseUrl: 'https://agent.example.com',
            type: 'Standard',
            assetIdentifier: 'asset-1',
            RegistrySource: { policyId: 'policy-id' },
          },
        ] as never,
        minHealthCheckDate: new Date(),
        trigger: 'Request',
      }
    );

    expect(result).toEqual([{ id: 'entry-1', status: 'Online' }]);
  });

  const recentlyChecked = (secondsAgo: number) => ({
    id: 'entry-1',
    status: $Enums.Status.Online,
    lastUptimeCheck: new Date(Date.now() - secondsAgo * 1000),
    uptimeEwma: 1,
    apiBaseUrl: 'https://agent.example.com',
    type: 'Standard',
    assetIdentifier: 'asset-1',
    RegistrySource: { policyId: 'policy-id' },
  });

  it('serves a request from cache when the entry was checked within a minute', async () => {
    global.fetch = jest.fn();
    jest
      .spyOn(prisma.registryEntry, 'findUnique')
      .mockResolvedValue({ id: 'entry-1', status: 'Online' } as never);
    const updateManySpy = jest.spyOn(prisma.registryEntry, 'updateMany');
    const createEventsSpy = jest.spyOn(prisma.healthCheckEvent, 'createMany');

    // The caller asks for a check newer than now; 30s old still counts.
    await healthCheckService.checkVerifyAndUpdateRegistryEntries({
      registryEntries: [recentlyChecked(30)] as never,
      minHealthCheckDate: new Date(Date.now() + 60_000),
      trigger: 'Request',
    });

    expect(global.fetch).not.toHaveBeenCalled();
    expect(updateManySpy).not.toHaveBeenCalled();
    expect(createEventsSpy).not.toHaveBeenCalled();
  });

  it('re-probes on request once the entry is older than a minute', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({ type: 'masumi-agent', agentIdentifier: 'asset-1' }),
    });
    jest
      .spyOn(prisma.registryEntry, 'findUnique')
      .mockResolvedValue({ id: 'entry-1', status: 'Online' } as never);
    jest.spyOn(prisma.registryEntry, 'findFirst').mockResolvedValue({
      status: $Enums.Status.Online,
      lastUptimeCheck: new Date(0),
      uptimeEwma: 1,
    } as never);
    jest
      .spyOn(prisma.registryEntry, 'updateMany')
      .mockResolvedValue({ count: 1 });
    jest
      .spyOn(prisma.healthCheckEvent, 'createMany')
      .mockResolvedValue({ count: 1 });

    await healthCheckService.checkVerifyAndUpdateRegistryEntries({
      registryEntries: [recentlyChecked(90)] as never,
      minHealthCheckDate: new Date(),
      trigger: 'Request',
    });

    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it('does not cap the scheduled job', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({ type: 'masumi-agent', agentIdentifier: 'asset-1' }),
    });
    jest
      .spyOn(prisma.registryEntry, 'findUnique')
      .mockResolvedValue({ id: 'entry-1', status: 'Online' } as never);
    jest.spyOn(prisma.registryEntry, 'findFirst').mockResolvedValue({
      status: $Enums.Status.Online,
      lastUptimeCheck: new Date(0),
      uptimeEwma: 1,
    } as never);
    jest
      .spyOn(prisma.registryEntry, 'updateMany')
      .mockResolvedValue({ count: 1 });
    jest
      .spyOn(prisma.healthCheckEvent, 'createMany')
      .mockResolvedValue({ count: 1 });

    await healthCheckService.checkVerifyAndUpdateRegistryEntries({
      registryEntries: [recentlyChecked(30)] as never,
      minHealthCheckDate: new Date(),
      trigger: 'Job',
    });

    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it('writes nothing for an entry returned unchecked', async () => {
    global.fetch = jest.fn();
    const updateSpy = jest.spyOn(prisma.registryEntry, 'update');
    const updateManySpy = jest.spyOn(prisma.registryEntry, 'updateMany');
    const createEventsSpy = jest
      .spyOn(prisma.healthCheckEvent, 'createMany')
      .mockResolvedValue({ count: 0 });
    const entry = {
      id: 'entry-1',
      status: $Enums.Status.Online,
      lastUptimeCheck: new Date(0),
      uptimeEwma: 1,
      apiBaseUrl: null,
      type: 'Standard',
      assetIdentifier: 'asset-1',
      RegistrySource: { policyId: null },
    };

    const result = await healthCheckService.checkVerifyAndUpdateRegistryEntries(
      {
        registryEntries: [entry] as never,
        minHealthCheckDate: new Date(),
        trigger: 'Request',
      }
    );

    // The snapshot is returned as is: a concurrent status write is kept.
    expect(result).toEqual([entry]);
    expect(updateSpy).not.toHaveBeenCalled();
    expect(updateManySpy).not.toHaveBeenCalled();
    expect(createEventsSpy).not.toHaveBeenCalled();
  });

  it('does not revive an entry burned while its probe ran', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({ type: 'masumi-agent', agentIdentifier: 'asset-1' }),
    });
    // Loaded as Online; the stored row is Deregistered by write time.
    jest.spyOn(prisma.registryEntry, 'findFirst').mockResolvedValue({
      status: $Enums.Status.Deregistered,
      lastUptimeCheck: new Date(0),
      uptimeEwma: 1,
    } as never);
    const stored = { id: 'entry-1', status: $Enums.Status.Deregistered };
    jest
      .spyOn(prisma.registryEntry, 'findUnique')
      .mockResolvedValue(stored as never);
    const updateManySpy = jest.spyOn(prisma.registryEntry, 'updateMany');
    const createEventsSpy = jest
      .spyOn(prisma.healthCheckEvent, 'createMany')
      .mockResolvedValue({ count: 0 });

    const result = await healthCheckService.checkVerifyAndUpdateRegistryEntries(
      {
        registryEntries: [recentlyChecked(90)] as never,
        minHealthCheckDate: new Date(),
        trigger: 'Job',
      }
    );

    expect(updateManySpy).not.toHaveBeenCalled();
    expect(createEventsSpy).not.toHaveBeenCalled();
    // The stored burn is returned, not the probe's Online.
    expect(result).toEqual([stored]);
  });

  it('returns the stored row when a newer check wrote first', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({ type: 'masumi-agent', agentIdentifier: 'asset-1' }),
    });
    jest.spyOn(prisma.registryEntry, 'findFirst').mockResolvedValue({
      status: $Enums.Status.Offline,
      lastUptimeCheck: new Date(Date.now() + 60_000),
      uptimeEwma: 1,
    } as never);
    const stored = { id: 'entry-1', status: $Enums.Status.Offline };
    jest
      .spyOn(prisma.registryEntry, 'findUnique')
      .mockResolvedValue(stored as never);
    const updateManySpy = jest.spyOn(prisma.registryEntry, 'updateMany');
    const createEventsSpy = jest
      .spyOn(prisma.healthCheckEvent, 'createMany')
      .mockResolvedValue({ count: 0 });

    const result = await healthCheckService.checkVerifyAndUpdateRegistryEntries(
      {
        registryEntries: [recentlyChecked(90)] as never,
        minHealthCheckDate: new Date(),
        trigger: 'Request',
      }
    );

    // Still listed, with the newer stored state; no write, no event.
    expect(result).toEqual([stored]);
    expect(updateManySpy).not.toHaveBeenCalled();
    expect(createEventsSpy).not.toHaveBeenCalled();
  });
});
