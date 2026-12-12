/** Protocol client: requests, notifications, credit-controlled streams. */

import fs from 'node:fs';
import { TUG_VERSION } from '../version.js';
import { DATA_HEADER_BYTES, FrameDecoder, MAX_DATA_BYTES, decodeData, encodeControl, encodeData } from './frame.js';
import { AgentError } from './errors.js';
import type { AgentTransport } from './transport.js';

export interface AgentInfo {
  protocol: { major: number; minor: number };
  agent: { version: string; installationId: string; os: string; arch: string; pid?: number };
  capabilities: Record<string, number>;
  limits: { maxControl: number; maxData: number; maxStreams: number; maxManifestEntries?: number };
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface IncomingStream {
  chunks: Buffer[];
  bytes: number;
  nextSeq: bigint;
  onData?: (chunk: Buffer) => void;
  sink?: (chunk: Buffer) => void;
  resetIdle?: () => void;
  resolve: (value: Buffer) => void;
  reject: (error: Error) => void;
}

export interface CollectOptions {
  readonly initialCredit?: number;
  /** Absolute stream watchdog; `null` disables it. */
  readonly timeoutMs?: number | null;
  /**
   * Reset on every DATA chunk. A stream that receives no data for this long is
   * `TRANSFER_STALLED`; `null` or absent disables the idle watchdog.
   */
  readonly idleTimeoutMs?: number | null;
  /** Called for each received DATA payload. Progress reporting must stay bounded. */
  readonly onData?: (chunk: Buffer) => void;
  /** Consume each payload instead of retaining it. The returned buffer is empty. */
  readonly sink?: (chunk: Buffer) => void;
  readonly signal?: AbortSignal;
}

const DEFAULT_TIMEOUT = 30_000;
const DEFAULT_CREDIT = 4 * 1024 * 1024;
/** Protocol 1.4 is a clean break: both sides pin exactly this major and minor. */
export const PROTOCOL_MAJOR = 1;
export const PROTOCOL_MINOR = 4;
/**
 * Capabilities every 1.4 agent provides, with the exact version the controller requires. A
 * version is part of the contract: `workspace.policy@1` never satisfies the `workspace.policy@2`
 * requirement.
 */
export const REQUIRED_CAPABILITIES = [
  { name: 'workspace.replicas', version: 1 },
  { name: 'workspace.policy', version: 2 },
  { name: 'workspace.invariant', version: 1 },
] as const;
/** The one optional capability a 1.4 controller checks before an attached operation. */
export const WORKSPACE_ATTACH_VERSION = 2;

export class AgentClient {
  private readonly transport: AgentTransport;
  private readonly decoder = new FrameDecoder();
  private readonly pending = new Map<string, Pending>();
  private readonly streams = new Map<number, IncomingStream>();
  private nextId = 1;
  private closed = false;
  private readonly collectStderr: boolean;
  private stderrChunks: Buffer[] = [];
  private stderrBytes = 0;
  private stderrEnded = false;
  private stderrWaiters: Array<() => void> = [];
  readonly info: AgentInfo;

  private constructor(transport: AgentTransport, info: AgentInfo, collectStderr = false) {
    this.transport = transport;
    this.info = info;
    this.collectStderr = collectStderr;
    this.transport.stdout.on('data', (chunk: Buffer) => this.onData(chunk));
    this.transport.stdout.on('end', () => {
      if (this.closed) return;
      this.closed = true;
      this.failAll(new AgentError('INVALID_FRAME', 'agent closed the connection'));
    });
    this.transport.stdin.on('error', (error: NodeJS.ErrnoException) => {
      if (this.closed) return;
      this.closed = true;
      this.failAll(new AgentError('INVALID_FRAME', `agent connection closed: ${error.message}`));
      try { this.transport.kill(); } catch { /* already gone */ }
    });
    this.transport.stdin.on('close', () => {
      if (this.closed) return;
      this.closed = true;
      this.failAll(new AgentError('INVALID_FRAME', 'agent closed the connection'));
      try { this.transport.kill(); } catch { /* already gone */ }
    });
    this.transport.stderr.on('data', (chunk: Buffer) => {
      if (process.env.TUG_DEBUG) process.stderr.write(chunk);
      if (!this.collectStderr || this.stderrBytes >= 1024) return;
      const part = chunk.subarray(0, 1024 - this.stderrBytes);
      this.stderrChunks.push(part);
      this.stderrBytes += part.length;
    });
    const markStderrEnded = () => {
      this.stderrEnded = true;
      for (const resolve of this.stderrWaiters) resolve();
      this.stderrWaiters = [];
    };
    this.transport.stderr.on('end', markStderrEnded);
    this.transport.stderr.on('close', markStderrEnded);
  }

  /** Wait briefly for pending stderr bytes; a helper can exit before its pipe is drained. */
  private async waitForStderr(timeoutMs: number): Promise<void> {
    if (this.stderrEnded) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, timeoutMs);
      this.stderrWaiters.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  /** Transport stderr, capped and stripped of control characters. */
  private stderrSummary(): string {
    return Buffer.concat(this.stderrChunks)
      .toString('utf8')
      .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, ' ')
      .replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  static async connect(transport: AgentTransport, options: { capabilities?: string[]; timeoutMs?: number } = {}): Promise<AgentClient> {
    const provisional = new AgentClient(transport, {
      protocol: { major: 0, minor: 0 },
      agent: { version: 'unknown', installationId: '', os: '', arch: '' },
      capabilities: {},
      limits: { maxControl: 0, maxData: 0, maxStreams: 0 },
    }, true);
    let result: AgentInfo;
    try {
      result = (await provisional.request('session.initialize', {
        protocol: { major: PROTOCOL_MAJOR, minor: PROTOCOL_MINOR },
        client: { name: 'tug', version: TUG_VERSION, instance: `${process.pid}-${Date.now()}` },
        capabilities: options.capabilities ?? [],
      }, options.timeoutMs ?? 15_000)) as AgentInfo;
    } catch (error) {
      if (error instanceof AgentError && error.code === 'INVALID_FRAME' && provisional.stderrBytes === 0) {
        // The helper may exit before the controller has drained its stderr pipe. Without this
        // wait a fast denial reaches the caller as a bare "agent closed the connection".
        await provisional.waitForStderr(100);
      }
      const detail = provisional.stderrSummary();
      provisional.close();
      if (error instanceof AgentError && error.code === 'INVALID_FRAME') {
        if (detail !== '') {
          throw new AgentError('INVALID_FRAME', `agent connection failed: ${detail}`, error.retryable, error.details);
        }
      }
      // An older release refuses the protocol 1.4 required capabilities. There is exactly one
      // connection attempt and no fallback: report the version mismatch, not a capability probe.
      if (error instanceof AgentError && error.code === 'UNSUPPORTED_CAPABILITY') {
        throw new AgentError(
          'UNSUPPORTED_PROTOCOL',
          `the agent is not a protocol 1.4 peer (${error.message}); upgrade controller and agent together`,
          false,
          error.details,
        );
      }
      throw error;
    }
    if (!result?.protocol || result.protocol.major !== PROTOCOL_MAJOR || result.protocol.minor !== PROTOCOL_MINOR) {
      provisional.close();
      throw new AgentError('UNSUPPORTED_PROTOCOL', `agent does not provide exactly protocol ${PROTOCOL_MAJOR}.${PROTOCOL_MINOR}; upgrade controller and agent together`);
    }
    // One spelling per capability: the agent's map is keyed by the unversioned name and carries
    // the exact integer version. A versioned map key (`workspace.policy@2`) is a second spelling
    // and is refused even when an unversioned entry is also present.
    for (const name of Object.keys(result.capabilities ?? {})) {
      if (name.includes('@')) {
        provisional.close();
        throw new AgentError('UNSUPPORTED_CAPABILITY', `agent advertises the versioned capability key ${name}; the response map carries unversioned names only`);
      }
    }
    for (const capability of REQUIRED_CAPABILITIES) {
      const advertised = result.capabilities?.[capability.name];
      if (advertised !== capability.version) {
        provisional.close();
        throw new AgentError('UNSUPPORTED_CAPABILITY', `agent does not provide ${capability.name}@${capability.version} (advertises ${String(advertised)}); upgrade controller and agent together`);
      }
    }
    const maxData = result.limits?.maxData;
    if (typeof maxData !== 'number' || !Number.isFinite(maxData) || maxData <= DATA_HEADER_BYTES) {
      provisional.close();
      throw new AgentError('UNSUPPORTED_CAPABILITY', `agent maxData ${String(maxData)} cannot carry a stream header`);
    }
    return new AgentClient(transport, result);
  }

  async request(method: string, params: unknown, timeoutMs = DEFAULT_TIMEOUT): Promise<unknown> {
    if (this.closed) throw new AgentError('INVALID_FRAME', 'agent connection is closed');
    const id = String(this.nextId++);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new AgentError('OPERATION_UNKNOWN', `${method} timed out after ${timeoutMs}ms`, true));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.transport.stdin.write(encodeControl({ jsonrpc: '2.0', id, method, params }));
    });
  }

  /** Register interest in an output stream and grant initial credit. */
  collect(streamId: number, options: CollectOptions = {}): Promise<Buffer> {
    if (this.streams.has(streamId)) throw new Error(`stream ${streamId} is already collected`);
    return new Promise<Buffer>((resolve, reject) => {
      const signal = options.signal;
      let idleTimer: NodeJS.Timeout | undefined;
      const clearIdle = () => {
        if (idleTimer !== undefined) clearTimeout(idleTimer);
        idleTimer = undefined;
      };
      const armIdle = () => {
        const idle = options.idleTimeoutMs;
        if (idle === undefined || idle === null) return;
        clearIdle();
        idleTimer = setTimeout(() => {
          idleTimer = undefined;
          if (timer !== undefined) clearTimeout(timer);
          this.streams.delete(streamId);
          signal?.removeEventListener('abort', onAbort);
          reject(new AgentError('TRANSFER_STALLED', `stream ${streamId} received no data for ${idle}ms`, true));
        }, idle);
      };
      const onAbort = () => {
        if (timer !== undefined) clearTimeout(timer);
        clearIdle();
        signal?.removeEventListener('abort', onAbort);
        this.streams.delete(streamId);
        reject(new AgentError('CANCELLED', 'operation cancelled'));
      };
      const timer = options.timeoutMs === null
        ? undefined
        : setTimeout(() => {
          clearIdle();
          this.streams.delete(streamId);
          signal?.removeEventListener('abort', onAbort);
          reject(new AgentError('OPERATION_UNKNOWN', `stream ${streamId} did not end`, true));
        }, options.timeoutMs ?? 120_000);
      if (signal?.aborted) {
        if (timer !== undefined) clearTimeout(timer);
        clearIdle();
        reject(new AgentError('CANCELLED', 'operation cancelled'));
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      armIdle();
      this.streams.set(streamId, {
        chunks: [],
        bytes: 0,
        nextSeq: 0n,
        onData: options.onData,
        ...(options.sink === undefined ? {} : { sink: options.sink }),
        ...(options.idleTimeoutMs === undefined || options.idleTimeoutMs === null ? {} : { resetIdle: armIdle }),
        resolve: (value) => { if (timer !== undefined) clearTimeout(timer); clearIdle(); signal?.removeEventListener('abort', onAbort); resolve(value); },
        reject: (error) => { if (timer !== undefined) clearTimeout(timer); clearIdle(); signal?.removeEventListener('abort', onAbort); reject(error); },
      });
      void this.credit(streamId, options.initialCredit ?? DEFAULT_CREDIT).catch(() => {});
    });
  }

  async credit(streamId: number, bytes: number): Promise<void> {
    await this.request('stream.credit', { streamId, bytes });
  }

  /** Upload bytes as DATA frames, then end the stream. */
  async upload(streamId: number, data: Buffer): Promise<unknown> {
    const chunkSize = Math.min(MAX_DATA_BYTES, this.info.limits.maxData - DATA_HEADER_BYTES);
    if (chunkSize < 1) throw new AgentError('UNSUPPORTED_CAPABILITY', 'agent maxData cannot carry a stream payload');
    let seq = 0n;
    for (let offset = 0; offset < data.length; offset += chunkSize) {
      const chunk = data.subarray(offset, offset + chunkSize);
      await this.writeData(streamId, seq, chunk);
      seq += 1n;
    }
    return this.request('stream.end', { streamId });
  }

  /** Upload a file in bounded chunks, then end the stream. */
  async uploadFile(streamId: number, file: string): Promise<unknown> {
    const chunkSize = Math.min(MAX_DATA_BYTES, this.info.limits.maxData - DATA_HEADER_BYTES);
    if (chunkSize < 1) throw new AgentError('UNSUPPORTED_CAPABILITY', 'agent maxData cannot carry a stream payload');
    let seq = 0n;
    for await (const value of fs.createReadStream(file, { highWaterMark: chunkSize })) {
      const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
      await this.writeData(streamId, seq, chunk);
      seq += 1n;
    }
    return this.request('stream.end', { streamId });
  }

  /** Stream an already-open regular file, so the hashed bytes are the uploaded bytes. */
  async uploadFd(streamId: number, fd: number, signal?: AbortSignal): Promise<unknown> {
    const chunkSize = Math.min(MAX_DATA_BYTES, this.info.limits.maxData - DATA_HEADER_BYTES);
    if (chunkSize < 1) throw new AgentError('UNSUPPORTED_CAPABILITY', 'agent maxData cannot carry a stream payload');
    let seq = 0n;
    for await (const value of fs.createReadStream('', { fd, start: 0, autoClose: false, highWaterMark: chunkSize })) {
      if (signal?.aborted) throw new AgentError('CANCELLED', 'operation cancelled');
      const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
      await this.writeData(streamId, seq, chunk);
      seq += 1n;
    }
    return this.request('stream.end', { streamId });
  }

  /** Receive a stream into a file without retaining it in memory. */
  async collectToFile(streamId: number, file: string, options: Omit<CollectOptions, 'sink'> = {}): Promise<Buffer> {
    const fd = fs.openSync(file, 'wx', 0o600);
    try {
      const result = await this.collect(streamId, {
        ...options,
        sink: (chunk) => {
          let offset = 0;
          while (offset < chunk.length) {
            offset += fs.writeSync(fd, chunk, offset);
          }
        },
      });
      fs.fsyncSync(fd);
      return result;
    } finally {
      fs.closeSync(fd);
    }
  }

  private async writeData(streamId: number, seq: bigint, chunk: Buffer): Promise<void> {
    if (this.closed) throw new AgentError('INVALID_FRAME', 'agent connection is closed');
    const accepted = this.transport.stdin.write(encodeData(streamId, seq, chunk));
    if (accepted) return;
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        this.transport.stdin.removeListener('drain', onDrain);
        this.transport.stdin.removeListener('error', onError);
        this.transport.stdin.removeListener('close', onClose);
      };
      const onDrain = () => { cleanup(); resolve(); };
      const onError = (error: NodeJS.ErrnoException) => { cleanup(); reject(error); };
      const onClose = () => {
        cleanup();
        reject(new AgentError('INVALID_FRAME', 'agent closed the connection'));
      };
      this.transport.stdin.once('drain', onDrain);
      this.transport.stdin.once('error', onError);
      this.transport.stdin.once('close', onClose);
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new AgentError('OPERATION_UNKNOWN', 'connection closed'));
    }
    this.pending.clear();
    for (const stream of this.streams.values()) {
      stream.reject(new AgentError('OPERATION_UNKNOWN', 'connection closed'));
    }
    this.streams.clear();
    this.transport.kill();
  }

  private onData(chunk: Buffer): void {
    let frames;
    try {
      frames = this.decoder.feed(chunk);
    } catch (error) {
      this.failAll(error instanceof Error ? error : new Error(String(error)));
      this.transport.kill();
      return;
    }
    for (const frame of frames) {
      if (frame.kind === 2) {
        this.onStreamData(frame.payload);
        continue;
      }
      let message;
      try {
        message = JSON.parse(frame.payload.toString('utf8'));
      } catch {
        this.failAll(new AgentError('INVALID_FRAME', 'agent sent invalid JSON'));
        return;
      }
      this.onControl(message);
    }
  }

  private onControl(message: Record<string, unknown>): void {
    if (typeof message.id === 'string' || typeof message.id === 'number') {
      const pending = this.pending.get(String(message.id));
      if (!pending) return;
      this.pending.delete(String(message.id));
      clearTimeout(pending.timer);
      if (message.error) {
        const error = message.error as { code?: string; message?: string; retryable?: boolean; data?: unknown };
        const details = error.data !== null && typeof error.data === 'object' && !Array.isArray(error.data)
          ? error.data as Record<string, unknown>
          : {};
        pending.reject(new AgentError(
          error.code ?? 'INTERNAL',
          error.message ?? 'agent error',
          error.retryable === true,
          details,
        ));
      } else {
        pending.resolve(message.result);
      }
      return;
    }
    if (message.method === 'stream.end') {
      const params = message.params as { streamId?: number };
      const stream = params?.streamId === undefined ? undefined : this.streams.get(params.streamId);
      if (!stream) return;
      this.streams.delete(params.streamId as number);
      stream.resolve(Buffer.concat(stream.chunks));
    }
  }

  private onStreamData(payload: Buffer): void {
    let header;
    try {
      header = decodeData(payload);
    } catch (error) {
      this.failAll(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    const stream = this.streams.get(header.streamId);
    if (!stream) return;
    if (header.seq !== stream.nextSeq) {
      this.streams.delete(header.streamId);
      stream.reject(new AgentError('INVALID_FRAME', 'stream sequence gap'));
      return;
    }
    stream.nextSeq += 1n;
    stream.resetIdle?.();
    if (stream.sink) {
      try {
        stream.sink(header.bytes);
      } catch (error) {
        this.streams.delete(header.streamId);
        stream.reject(error instanceof Error ? error : new Error(String(error)));
        return;
      }
    } else {
      stream.chunks.push(header.bytes);
    }
    stream.bytes += header.bytes.length;
    try {
      stream.onData?.(header.bytes);
    } catch {
      // A progress observer cannot invalidate protocol bytes already accepted.
    }
    // Keep the pipe flowing: grant credit as data is consumed.
    void this.credit(header.streamId, header.bytes.length * 2 + 1024).catch(() => {});
  }

  private failAll(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    for (const stream of this.streams.values()) stream.reject(error);
    this.streams.clear();
  }
}
