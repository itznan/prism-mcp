import zlib from "node:zlib";
import { PrismMcpError } from "../errors.js";

export type NbtValue =
  | number
  | bigint
  | string
  | Buffer
  | number[]
  | bigint[]
  | NbtValue[]
  | { [key: string]: NbtValue };

const enum Tag {
  End = 0,
  Byte = 1,
  Short = 2,
  Int = 3,
  Long = 4,
  Float = 5,
  Double = 6,
  ByteArray = 7,
  String = 8,
  List = 9,
  Compound = 10,
  IntArray = 11,
  LongArray = 12,
}

class NbtReader {
  private offset = 0;

  constructor(private readonly buf: Buffer) {}

  private ensure(bytes: number): void {
    if (this.offset + bytes > this.buf.length) {
      throw new PrismMcpError("NBT_PARSE_ERROR", "Unexpected end of NBT buffer.");
    }
  }

  readU8(): number {
    this.ensure(1);
    const v = this.buf.readUInt8(this.offset);
    this.offset += 1;
    return v;
  }

  readI8(): number {
    this.ensure(1);
    const v = this.buf.readInt8(this.offset);
    this.offset += 1;
    return v;
  }

  readI16(): number {
    this.ensure(2);
    const v = this.buf.readInt16BE(this.offset);
    this.offset += 2;
    return v;
  }

  readU16(): number {
    this.ensure(2);
    const v = this.buf.readUInt16BE(this.offset);
    this.offset += 2;
    return v;
  }

  readI32(): number {
    this.ensure(4);
    const v = this.buf.readInt32BE(this.offset);
    this.offset += 4;
    return v;
  }

  readI64(): bigint {
    this.ensure(8);
    const v = this.buf.readBigInt64BE(this.offset);
    this.offset += 8;
    return v;
  }

  readF32(): number {
    this.ensure(4);
    const v = this.buf.readFloatBE(this.offset);
    this.offset += 4;
    return v;
  }

  readF64(): number {
    this.ensure(8);
    const v = this.buf.readDoubleBE(this.offset);
    this.offset += 8;
    return v;
  }

  readString(): string {
    const len = this.readU16();
    this.ensure(len);
    const v = this.buf.toString("utf8", this.offset, this.offset + len);
    this.offset += len;
    return v;
  }

  readPayload(tagType: number, depth = 0): NbtValue {
    if (depth > 64) {
      throw new PrismMcpError("NBT_PARSE_ERROR", "NBT nesting depth exceeded limit (64).");
    }

    switch (tagType) {
      case Tag.Byte:
        return this.readI8();
      case Tag.Short:
        return this.readI16();
      case Tag.Int:
        return this.readI32();
      case Tag.Long:
        return this.readI64();
      case Tag.Float:
        return this.readF32();
      case Tag.Double:
        return this.readF64();
      case Tag.ByteArray: {
        const len = this.readI32();
        if (len < 0) throw new PrismMcpError("NBT_PARSE_ERROR", "Negative ByteArray length.");
        this.ensure(len);
        const slice = Buffer.from(this.buf.subarray(this.offset, this.offset + len));
        this.offset += len;
        return slice;
      }
      case Tag.String:
        return this.readString();
      case Tag.List: {
        const elemType = this.readU8();
        const len = this.readI32();
        if (len < 0) throw new PrismMcpError("NBT_PARSE_ERROR", "Negative List length.");
        const arr: NbtValue[] = [];
        for (let i = 0; i < len; i++) {
          arr.push(this.readPayload(elemType, depth + 1));
        }
        return arr;
      }
      case Tag.Compound: {
        const obj: { [key: string]: NbtValue } = {};
        while (true) {
          const nextType = this.readU8();
          if (nextType === Tag.End) break;
          const name = this.readString();
          obj[name] = this.readPayload(nextType, depth + 1);
        }
        return obj;
      }
      case Tag.IntArray: {
        const len = this.readI32();
        if (len < 0) throw new PrismMcpError("NBT_PARSE_ERROR", "Negative IntArray length.");
        this.ensure(len * 4);
        const arr: number[] = [];
        for (let i = 0; i < len; i++) {
          arr.push(this.readI32());
        }
        return arr;
      }
      case Tag.LongArray: {
        const len = this.readI32();
        if (len < 0) throw new PrismMcpError("NBT_PARSE_ERROR", "Negative LongArray length.");
        this.ensure(len * 8);
        const arr: bigint[] = [];
        for (let i = 0; i < len; i++) {
          arr.push(this.readI64());
        }
        return arr;
      }
      default:
        throw new PrismMcpError("NBT_PARSE_ERROR", `Unknown NBT tag type: ${tagType}`);
    }
  }

  readRoot(): { name: string; value: { [key: string]: NbtValue } } {
    const rootType = this.readU8();
    if (rootType !== Tag.Compound) {
      throw new PrismMcpError("NBT_PARSE_ERROR", `Expected root TAG_Compound (10), got ${rootType}`);
    }
    const name = this.readString();
    const value = this.readPayload(Tag.Compound) as { [key: string]: NbtValue };
    return { name, value };
  }
}

export function parseNbtBuffer(raw: Buffer): { name: string; value: { [key: string]: NbtValue } } {
  const isGzip = raw.length >= 2 && raw[0] === 0x1f && raw[1] === 0x8b;
  let data: Buffer;
  try {
    data = isGzip ? zlib.gunzipSync(raw, { maxOutputLength: 32 * 1024 * 1024 }) : raw;
  } catch (err) {
    throw new PrismMcpError(
      "NBT_PARSE_ERROR",
      `Failed to decompress NBT data: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  return new NbtReader(data).readRoot();
}

export type WorldGameType = "Survival" | "Creative" | "Adventure" | "Spectator" | "Undefined" | `Unknown (${number})`;

export function gameTypeToString(code: number | undefined): WorldGameType {
  switch (code) {
    case 0:
      return "Survival";
    case 1:
      return "Creative";
    case 2:
      return "Adventure";
    case 3:
      return "Spectator";
    case undefined:
      return "Undefined";
    default:
      return `Unknown (${code})`;
  }
}

export interface ParsedLevelDat {
  levelName: string | null;
  lastPlayedMs: number | null;
  gameType: WorldGameType;
  seed: string | null;
}

function asCompound(v: NbtValue | undefined): { [key: string]: NbtValue } | null {
  if (v && typeof v === "object" && !Array.isArray(v) && !Buffer.isBuffer(v)) {
    return v as { [key: string]: NbtValue };
  }
  return null;
}

export function parseLevelDat(levelDatBuffer: Buffer, worldGenSettingsBuffer?: Buffer): ParsedLevelDat {
  const root = parseNbtBuffer(levelDatBuffer);
  const data = asCompound(root.value.Data);
  if (!data) {
    throw new PrismMcpError("NBT_PARSE_ERROR", "level.dat missing 'Data' compound tag.");
  }

  const levelName = typeof data.LevelName === "string" ? data.LevelName : null;
  const lastPlayedMs = typeof data.LastPlayed === "bigint" ? Number(data.LastPlayed) : null;
  const gameTypeCode = typeof data.GameType === "number" ? data.GameType : undefined;

  let seedBigInt: bigint | null = null;
  const worldGen = asCompound(data.WorldGenSettings);
  if (worldGen && typeof worldGen.seed === "bigint") {
    seedBigInt = worldGen.seed;
  } else if (typeof data.RandomSeed === "bigint") {
    seedBigInt = data.RandomSeed;
  }

  if ((seedBigInt === null || seedBigInt === 0n) && worldGenSettingsBuffer) {
    try {
      const wgRoot = parseNbtBuffer(worldGenSettingsBuffer);
      const wgData = asCompound(wgRoot.value.data);
      if (wgData && typeof wgData.seed === "bigint") {
        seedBigInt = wgData.seed;
      }
    } catch {
      // Optional fallback per World.cpp:278-283
    }
  }

  return {
    levelName,
    lastPlayedMs,
    gameType: gameTypeToString(gameTypeCode),
    seed: seedBigInt !== null ? seedBigInt.toString() : null,
  };
}
