import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import type { WinnerReplayExecutor, WinnerReplaySlice } from "../../../../coordinator/core/winner-replay.ts";
import { MAX_WINNER_REPLAY_CHECKPOINT_BYTES } from "../../../../coordinator/core/winner-replay-runner.ts";

interface WasmModule {
  HEAPU8: Uint8Array;
  _malloc(bytes: number): number;
  _free(pointer: number): void;
  _i4917_resume_create(program: number, length: number): number;
  _i4917_resume_advance_flat(handle: number, budget: number, output: number): void;
  _i4917_resume_checkpoint_size(handle: number): number;
  _i4917_resume_checkpoint_write(handle: number, buffer: number, size: number): boolean;
  _i4917_resume_checkpoint_restore(buffer: number, size: number): number;
  _i4917_resume_destroy(handle: number): void;
}

type WasmModuleFactory = (options: { wasmBinary: Uint8Array }) => Promise<WasmModule>;

type ReplayInput = Parameters<WinnerReplayExecutor["runSlice"]>[0];

function candidateProgram(candidateId: string, length: number): Uint8Array {
  if (!Number.isSafeInteger(length) || length < 1 || length > 16) throw new RangeError("length must be from 1 through 16");
  if (!/^(0|[1-9][0-9]*)$/.test(candidateId)) throw new TypeError("candidateId must be a canonical decimal integer");
  const id = BigInt(candidateId);
  if (id >= 1n << BigInt(length * 4)) throw new RangeError("candidateId is outside its candidate space");
  const program = new Uint8Array(length);
  for (let index = 0; index < length; index += 1) {
    program[index] = Number((id >> BigInt((length - index - 1) * 4)) & 15n);
  }
  return program;
}

function decimal(low: number, high: number): string {
  return ((BigInt(high) << 32n) | BigInt(low)).toString();
}

/** Replays one bounded candidate slice in the pinned Emscripten WASM evaluator. */
export class WasmReplayExecutor implements WinnerReplayExecutor {
  readonly buildId: string;
  readonly semanticsRevision: string;
  readonly #modulePath: string;
  readonly #binaryPath: string;
  readonly #instructionBudget: number;
  #modulePromise: Promise<WasmModule> | undefined;

  constructor(options: { modulePath: string; binaryPath: string; buildId: string; semanticsRevision: string; instructionBudget?: number }) {
    if (!options.modulePath || !options.binaryPath || !options.buildId || !options.semanticsRevision) {
      throw new TypeError("WASM paths and trusted evaluator identity are required");
    }
    this.#instructionBudget = options.instructionBudget ?? 100_000;
    if (!Number.isSafeInteger(this.#instructionBudget) || this.#instructionBudget < 1 || this.#instructionBudget > 0xffff_ffff) {
      throw new RangeError("instructionBudget must fit a positive uint32");
    }
    this.#modulePath = options.modulePath;
    this.#binaryPath = options.binaryPath;
    this.buildId = options.buildId;
    this.semanticsRevision = options.semanticsRevision;
  }

  async runSlice(input: ReplayInput): Promise<Omit<WinnerReplaySlice, "executorBuildId">> {
    if (input.semanticsRevision !== this.semanticsRevision) {
      throw new Error("WASM evaluator does not support the requested semantics revision");
    }
    const program = candidateProgram(input.candidateId, input.length);
    if (input.checkpoint && (input.checkpoint.byteLength === 0 || input.checkpoint.byteLength > MAX_WINNER_REPLAY_CHECKPOINT_BYTES)) {
      throw new RangeError("checkpoint is empty or exceeds the 32 MiB limit");
    }
    const module = await this.#getModule();
    const outputPointer = module._malloc(24);
    if (!outputPointer) throw new Error("WASM evaluator could not allocate its result buffer");
    let handle = 0;
    try {
      if (input.checkpoint) {
        const checkpointPointer = module._malloc(input.checkpoint.byteLength);
        if (!checkpointPointer) throw new Error("WASM evaluator could not allocate its checkpoint buffer");
        try {
          module.HEAPU8.set(input.checkpoint, checkpointPointer);
          handle = module._i4917_resume_checkpoint_restore(checkpointPointer, input.checkpoint.byteLength);
        } finally {
          module._free(checkpointPointer);
        }
      } else {
        const programPointer = module._malloc(program.byteLength);
        if (!programPointer) throw new Error("WASM evaluator could not allocate its program buffer");
        try {
          module.HEAPU8.set(program, programPointer);
          handle = module._i4917_resume_create(programPointer, program.byteLength);
        } finally {
          module._free(programPointer);
        }
      }
      if (!handle) throw new Error("WASM evaluator rejected the candidate or checkpoint");
      module._i4917_resume_advance_flat(handle, this.#instructionBudget, outputPointer);
      const result = new Uint32Array(module.HEAPU8.buffer, outputPointer, 6);
      const status = result[0];
      const steps = decimal(result[1]!, result[2]!);
      const actualScore = decimal(result[3]!, result[4]!);
      if (status === 0) return { status: "halted", steps, actualScore };
      if (status === 1) return { status: "cycle", steps, actualScore };
      if (status === 3) return { status: "error", steps, actualScore };
      if (status !== 2) throw new Error(`WASM evaluator returned unknown replay status ${status}`);

      const checkpointSize = module._i4917_resume_checkpoint_size(handle);
      if (!Number.isSafeInteger(checkpointSize) || checkpointSize < 1 || checkpointSize > MAX_WINNER_REPLAY_CHECKPOINT_BYTES) {
        throw new RangeError("WASM evaluator checkpoint exceeds the 32 MiB limit");
      }
      const checkpointPointer = module._malloc(checkpointSize);
      if (!checkpointPointer) throw new Error("WASM evaluator could not allocate its checkpoint output");
      try {
        if (!module._i4917_resume_checkpoint_write(handle, checkpointPointer, checkpointSize)) {
          throw new Error("WASM evaluator failed to serialize its checkpoint");
        }
        const checkpoint = module.HEAPU8.slice(checkpointPointer, checkpointPointer + checkpointSize);
        return { status: "pending", steps, actualScore, checkpoint };
      } finally {
        module._free(checkpointPointer);
      }
    } finally {
      if (handle) module._i4917_resume_destroy(handle);
      module._free(outputPointer);
    }
  }

  #getModule(): Promise<WasmModule> {
    this.#modulePromise ??= this.#loadModule();
    return this.#modulePromise;
  }

  async #loadModule(): Promise<WasmModule> {
    const generated = await import(pathToFileURL(this.#modulePath).href) as { default?: WasmModuleFactory };
    if (typeof generated.default !== "function") throw new TypeError("generated WASM glue does not export a module factory");
    const wasmBinary = new Uint8Array(await readFile(this.#binaryPath));
    return generated.default({ wasmBinary });
  }
}
