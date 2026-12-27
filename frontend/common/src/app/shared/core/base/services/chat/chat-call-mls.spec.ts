import { afterEach, describe, expect, it, vi } from 'vitest';
import { CoreCrypto, Database } from '@wireapp/core-crypto/browser';
import { ChatCallMls, decodeCallBytes, encodeCallBytes, type CallMlsCommit } from './chat-call-mls';

// Represent Wire handles only at its public boundary. The adapter owns the
// call context, transport, roster checks, operation ordering and disposal.
vi.mock('@wireapp/core-crypto/browser', () => {
  class Bytes {
    constructor(readonly value: Uint8Array) {}
    serialize() { return this.value; }
  }
  class Id {
    constructor(readonly value: string | bigint) {}
    toString() { return String(this.value); }
  }
  return {
    initWasmModule: vi.fn(),
    Database: { inMemory: vi.fn() },
    CoreCrypto: { new: vi.fn() },
    ConversationId: class extends Bytes { uniffiDestroy = vi.fn(); },
    ClientId: class { constructor(readonly user: Id, readonly device: Id, readonly domain: string) {} },
    Uuid: Id, DeviceId: Id, KeyPackage: Bytes, Welcome: Bytes,
    Credential: { basic: vi.fn(() => 'credential') },
    CipherSuite: { Mls128Dhkemx25519Aes128gcmSha256Ed25519: 'suite' },
    MlsTransportError: { MessageRejected: class extends Error {
      constructor({ reason }: { reason: string }) { super(reason); }
    } },
    CoreCryptoError: { Mls: { instanceOf: (error: unknown) => error instanceof Error && error.name === 'Mls' } },
    MlsError: { MessageEpochTooOld: { instanceOf: (error: unknown) => error === 'TooOld' } }
  };
});

interface WireTransport {
  sendCommitBundle(bundle: { commit: Uint8Array; welcome?: { serialize(): Uint8Array } }): Promise<void>;
  prepareForTransport(): Promise<never>;
}

const client = (id: string) => ({
  deserialize: () => ({ userId: id }),
  equals: (other: { deserialize(): { userId: string } }) => other.deserialize().userId === id
});
const encoded = (text: string) => new TextEncoder().encode(text);
const decoded = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const bundle: CallMlsCommit = { commit: btoa('change'), welcome: btoa('invite'), members: ['sam', 'me'] };

function wire() {
  const database = { uniffiDestroy: vi.fn() };
  const ctx = {
    mlsInit: vi.fn(), addCredential: vi.fn(async () => 'reference'),
    generateKeyPackage: vi.fn().mockResolvedValue({ serialize: () => encoded('package') }),
    createConversation: vi.fn(), removeClientsFromConversation: vi.fn(), addClientsToConversation: vi.fn(),
    wipeConversation: vi.fn(), conversationExists: vi.fn().mockResolvedValue(false),
    processWelcomeMessage: vi.fn(), decryptMessage: vi.fn(), encryptMessage: vi.fn()
  };
  const core = {
    transaction: vi.fn(async (operation: (context: typeof ctx) => Promise<unknown>) => operation(ctx)),
    conversationExists: ctx.conversationExists, getClientIds: vi.fn().mockResolvedValue([client('me'), client('sam')]),
    exportSecretKey: vi.fn(), uniffiDestroy: vi.fn()
  };
  vi.mocked(Database.inMemory).mockResolvedValue(database as unknown as Database);
  vi.mocked(CoreCrypto.new).mockReturnValue(core as unknown as CoreCrypto);
  const send = vi.fn(async (_commit: CallMlsCommit) => {});
  const transport = (): WireTransport => ctx.mlsInit.mock.calls[0][1];
  const create = () => ChatCallMls.create('room', send);
  return { core, ctx, database, create, send, transport };
}

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe('Call message framing', () => {
  it('round-trips binary octets through the signaling string and bounds both input sizes', () => {
    const bytes = Uint8Array.from({ length: 32768 }, (_, index) => index % 256);
    expect(decodeCallBytes(encodeCallBytes(bytes))).toEqual(bytes);
    expect(encodeCallBytes(new Uint8Array())).toBe('');
    expect(() => encodeCallBytes(new Uint8Array(32769))).toThrow('Call message too large');
    expect(() => decodeCallBytes('A'.repeat(49153))).toThrow('Call message too large');
    expect(() => decodeCallBytes('invalid!')).toThrow();
  });
});

describe('Wire MLS call adapter', () => {
  it('issues a one-hour package per client, disables history sharing, and releases even an unused room exactly once', async () => {
    const { ctx, create, database, core, transport } = wire();
    const room = await create();
    const identity = ctx.mlsInit.mock.calls[0][0];
    expect(identity).toMatchObject({ user: { value: room.clientId }, device: { value: 0n }, domain: 'call.myscoutee' });
    expect(ctx.generateKeyPackage).toHaveBeenCalledExactlyOnceWith('reference', 3_600_000);
    expect(room.bundle()).toBe(btoa('package'));
    await expect(transport().prepareForTransport()).rejects.toThrow('Call history sharing is disabled');
    expect(await room.exists()).toBe(false);
    const id = core.conversationExists.mock.calls[0][0];
    expect(id.value).toEqual(encoded('room'));
    await room.destroy();
    await room.destroy();
    expect(room.bundle()).toBe('');
    expect(ctx.wipeConversation).not.toHaveBeenCalled();
    expect(core.uniffiDestroy).toHaveBeenCalledOnce();
    expect(database.uniffiDestroy).toHaveBeenCalledOnce();
    expect(id.uniffiDestroy).toHaveBeenCalledOnce();
    await expect(room.exists()).rejects.toThrow('Call ended');
  });

  it('closes the in-memory store if initial package creation fails', async () => {
    const { ctx, create, database, core } = wire();
    ctx.generateKeyPackage.mockRejectedValueOnce(new Error('package unavailable'));
    await expect(create()).rejects.toThrow('package unavailable');
    expect(core.uniffiDestroy).toHaveBeenCalledOnce();
    expect(database.uniffiDestroy).toHaveBeenCalledOnce();
  });

  it('removes departed clients before adding newcomers and sends distinct rosters for both commits', async () => {
    const { core, create, ctx, send, transport } = wire();
    const room = await create();
    const me = client('me'), left = client('left');
    core.getClientIds.mockResolvedValueOnce([me, left]).mockResolvedValueOnce([me]);
    ctx.removeClientsFromConversation.mockImplementationOnce(() => transport().sendCommitBundle({ commit: encoded('leave') }));
    ctx.addClientsToConversation.mockImplementationOnce(() => transport().sendCommitBundle({
      commit: encoded('change'), welcome: { serialize: () => encoded('invite') }
    }));
    const members = [{ clientId: 'sam', bundle: btoa('sam-key') }, { clientId: 'me', bundle: room.bundle() }];
    await room.reconcile(members);
    const id = ctx.createConversation.mock.calls[0][0];
    expect(ctx.createConversation).toHaveBeenCalledWith(id, 'reference');
    expect(ctx.removeClientsFromConversation).toHaveBeenCalledWith(id, [left]);
    const [target, packages] = ctx.addClientsToConversation.mock.calls[0];
    expect(target).toBe(id);
    expect(packages).toHaveLength(1);
    expect(decoded(packages[0].serialize())).toBe('sam-key');
    expect(send.mock.calls).toEqual([[{ commit: btoa('leave'), members: ['me'] }], [bundle]]);
    core.conversationExists.mockResolvedValue(true);
    await room.reconcile(members);
    expect(ctx.createConversation).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledTimes(2);
    expect(await room.memberIds()).toEqual(['me', 'sam']);
    await expect(room.validateMembers(['sam', 'me'])).resolves.toBeUndefined();
    await expect(room.validateMembers(['me'])).rejects.toThrow('MLS roster identity mismatch');
    await room.destroy();
    expect(ctx.wipeConversation).toHaveBeenCalledWith(id);
  });

  it('maps rejected transport to the declared Wire error and keeps later operations usable', async () => {
    const { create, send, transport } = wire();
    const room = await create();
    send.mockRejectedValueOnce(new Error('socket closed'));
    await expect(transport().sendCommitBundle({ commit: encoded('change') })).rejects.toThrow('Call commit transport rejected');
    expect(await room.exists()).toBe(false);
    await room.destroy();
  });

  it('requires a welcome for this call and validates the resulting roster regardless of ordering', async () => {
    const { ctx, create } = wire();
    const room = await create();
    await expect(room.accept({ ...bundle, welcome: undefined })).rejects.toThrow('Missing MLS Welcome');
    ctx.processWelcomeMessage.mockResolvedValueOnce({ equals: () => false });
    await expect(room.accept(bundle)).rejects.toThrow('MLS call context mismatch');
    const equals = vi.fn(() => true);
    ctx.processWelcomeMessage.mockResolvedValue({ equals });
    await room.accept(bundle);
    expect(decoded(ctx.processWelcomeMessage.mock.calls.at(-1)![0].serialize())).toBe('invite');
    expect(equals).toHaveBeenCalledWith(expect.objectContaining({ value: encoded('room') }));
    await expect(room.accept({ ...bundle, members: ['me', 'other'] })).rejects.toThrow('MLS roster identity mismatch');
    expect(ctx.decryptMessage).not.toHaveBeenCalled();
    await room.destroy();
  });

  it('only accepts ordered, active membership commits for an existing room', async () => {
    const { ctx, create } = wire();
    const room = await create();
    ctx.conversationExists.mockResolvedValue(true);
    ctx.decryptMessage
      .mockResolvedValueOnce({ tag: 'Text' })
      .mockResolvedValueOnce({ tag: 'Commit', inner: { isActive: false } })
      .mockResolvedValueOnce({ tag: 'Commit', inner: { isActive: true, bufferedMessages: [{}] } })
      .mockResolvedValueOnce({ tag: 'Commit', inner: { isActive: true } });
    await expect(room.accept(bundle)).rejects.toThrow('Invalid MLS membership commit');
    await expect(room.accept(bundle)).rejects.toThrow('Invalid MLS membership commit');
    await expect(room.accept(bundle)).rejects.toThrow('Unordered call signaling');
    await room.accept(bundle);
    expect(decoded(ctx.decryptMessage.mock.calls.at(-1)![1])).toBe('change');
    expect(ctx.processWelcomeMessage).not.toHaveBeenCalled();
    await room.destroy();
  });

  it('preserves UTF-8 application payloads and attributes messages to their Wire sender', async () => {
    const { ctx, create } = wire();
    const room = await create();
    const payload = { camera: true, name: 'Ági' };
    const plaintext = JSON.stringify(payload);
    ctx.encryptMessage.mockResolvedValueOnce(encoded('framed'));
    expect(await room.encrypt(payload)).toBe(btoa('framed'));
    expect(ctx.encryptMessage).toHaveBeenCalledWith(expect.anything(), encoded(plaintext));
    ctx.decryptMessage.mockResolvedValueOnce({ tag: 'Text', inner: { senderClientId: client('sam'), plaintext: encoded(plaintext) } });
    expect(await room.decrypt(btoa('framed'))).toEqual({ clientId: 'sam', plaintext });
    expect(decoded(ctx.decryptMessage.mock.calls[0][1])).toBe('framed');
    await room.destroy();
  });

  it('ignores a stale epoch but surfaces unrelated Wire failures and non-text messages', async () => {
    const { ctx, create } = wire();
    const room = await create();
    const wireError = (mlsError: string) => Object.assign(new Error('message rejected'), { name: 'Mls', inner: { mlsError } });
    ctx.decryptMessage
      .mockRejectedValueOnce(wireError('TooOld'))
      .mockRejectedValueOnce(wireError('Other'))
      .mockResolvedValueOnce({ tag: 'Commit' });
    expect(await room.decrypt(bundle.commit)).toBeNull();
    await expect(room.decrypt(bundle.commit)).rejects.toThrow('message rejected');
    await expect(room.decrypt(bundle.commit)).rejects.toThrow('Expected an MLS application message');
    await room.destroy();
  });

  it.each([false, true])('disposes the exported bytes after formatting or digest failure (fails=%s)', async fails => {
    const { core, create } = wire();
    const room = await create();
    const secret = new Uint8Array(32).fill(5);
    const exported = { copyBytes: () => secret, uniffiDestroy: vi.fn() };
    core.exportSecretKey.mockResolvedValueOnce(exported);
    const digest = vi.fn().mockResolvedValue(Uint8Array.from({ length: 32 }, (_, index) => index).buffer);
    if (fails) digest.mockRejectedValueOnce(new Error('digest unavailable'));
    vi.stubGlobal('crypto', { subtle: { digest } });
    if (fails) await expect(room.verificationCode()).rejects.toThrow('digest unavailable');
    else expect(await room.verificationCode()).toBe('0001 0203 0405 0607 0809 0a0b');
    expect(core.exportSecretKey).toHaveBeenCalledWith(expect.anything(), 32);
    expect(digest).toHaveBeenCalledWith('SHA-256', secret);
    expect(secret).toEqual(new Uint8Array(32));
    expect(exported.uniffiDestroy).toHaveBeenCalledOnce();
    await room.destroy();
  });

  it('waits for the in-flight operation and cancels queued work before disposal, even if wiping fails', async () => {
    const { core, ctx, create, database } = wire();
    const room = await create();
    let release!: () => void;
    core.conversationExists.mockReturnValueOnce(new Promise<boolean>(resolve => { release = () => resolve(true); }))
      .mockResolvedValue(true);
    ctx.wipeConversation.mockRejectedValueOnce(new Error('wipe failed'));
    const active = room.exists();
    const queued = room.memberIds();
    await Promise.resolve();
    const disposing = room.destroy();
    expect(core.uniffiDestroy).not.toHaveBeenCalled();
    release();
    expect(await active).toBe(true);
    await expect(queued).rejects.toThrow('Call ended');
    await expect(disposing).rejects.toThrow('wipe failed');
    expect(core.getClientIds).not.toHaveBeenCalled();
    expect(core.uniffiDestroy).toHaveBeenCalledOnce();
    expect(database.uniffiDestroy).toHaveBeenCalledOnce();
  });
});
