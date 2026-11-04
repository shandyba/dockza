import { describe, it, expect, beforeEach, vi } from 'vitest';
import * as containersApi from '@docker/containers';
import * as networksApi from '@docker/networks';
import * as volumesApi from '@docker/volumes';
import { downStack, stopStack } from '@docker/stacks';

vi.mock('@docker/containers');
vi.mock('@docker/networks');
vi.mock('@docker/volumes');

const api = { id: 'c-api', name: 'api' };
const db = { id: 'c-db', name: 'db' };
const worker = { id: 'c-worker', name: 'worker' };

beforeEach(() => vi.resetAllMocks());

describe('stopStack', () => {
  it('stops a wave at a time', async () => {
    const order: string[] = [];
    vi.mocked(containersApi.stopContainer).mockImplementation(async (id) => {
      order.push(id);
    });
    await stopStack('shop', [[api, worker], [db]]);
    expect(order.indexOf('c-db')).toBe(2);
  });

  it('keeps going past a failure and names everything that failed', async () => {
    vi.mocked(containersApi.stopContainer).mockImplementation(async (id) => {
      if (id !== 'c-db') throw new Error(`Failed to stop container ${id}: boom`);
    });
    await expect(stopStack('shop', [[api, worker], [db]])).rejects.toThrow(
      "Stack shop: couldn't stop api, worker — Failed to stop container c-api: boom",
    );
    expect(containersApi.stopContainer).toHaveBeenCalledWith('c-db');
  });
});

describe('downStack', () => {
  const targets = {
    stop: [[api], [db]],
    containers: [api, db],
    anonymousVolumes: false,
    networks: [{ id: 'n1', name: 'shop_default' }],
    volumes: [],
    images: [],
  };

  it('removes what it is given, under the stack name', async () => {
    await downStack('shop', targets);
    expect(containersApi.removeContainer).toHaveBeenCalledWith('c-api', { volumes: false, force: true });
    expect(networksApi.removeNetwork).toHaveBeenCalledWith('n1');
    expect(volumesApi.removeVolume).not.toHaveBeenCalled();
  });

  it('removes the other containers when one will not go, naming it once; its network stays', async () => {
    vi.mocked(containersApi.stopContainer).mockRejectedValue(new Error('stuck'));
    vi.mocked(containersApi.removeContainer).mockImplementation(async (id) => {
      if (id === 'c-api') throw new Error('in use');
    });
    await expect(downStack('shop', targets)).rejects.toThrow("Stack shop: couldn't remove api, db — stuck");
    expect(containersApi.removeContainer).toHaveBeenCalledWith('c-db', { volumes: false, force: true });
    expect(networksApi.removeNetwork).not.toHaveBeenCalled();
  });
});
