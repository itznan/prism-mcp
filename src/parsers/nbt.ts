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

class NbtWriter {
  private readonly chunks: Buffer[] = [];

  writeU8(v: number): void {
    const b = Buffer.allocUnsafe(1);
    b.writeUInt8(v, 0);
    this.chunks.push(b);
  }

  writeI8(v: number): void {
    const b = Buffer.allocUnsafe(1);
    b.writeInt8(v, 0);
    this.chunks.push(b);
  }

  writeI32(v: number): void {
    const b = Buffer.allocUnsafe(4);
    b.writeInt32BE(v, 0);
    this.chunks.push(b);
  }

  writeString(s: string): void {
    const utf8 = Buffer.from(s, "utf8");
    if (utf8.length > 0xffff) {
      throw new PrismMcpError("NBT_WRITE_ERROR", `NBT string exceeds 65535 bytes (got ${utf8.length}).`);
    }
    const lenBuf = Buffer.allocUnsafe(2);
    lenBuf.writeUInt16BE(utf8.length, 0);
    this.chunks.push(lenBuf, utf8);
  }

  writeTagHeader(tagType: number, name: string): void {
    this.writeU8(tagType);
    this.writeString(name);
  }

  toBuffer(): Buffer {
    return Buffer.concat(this.chunks);
  }
}

export interface ServerDatEntry {
  name: string;
  ip: string;
  hidden?: boolean;
  acceptTextures?: boolean;
  icon?: string;
}

export function parseServersDat(raw: Buffer): ServerDatEntry[] {
  if (raw.length === 0) return [];
  const root = parseNbtBuffer(raw);
  const serversRaw = root.value.servers;
  if (!Array.isArray(serversRaw)) return [];

  const result: ServerDatEntry[] = [];
  for (const item of serversRaw) {
    const compound = asCompound(item);
    if (!compound) continue;
    const name = typeof compound.name === "string" ? compound.name : "";
    const ip = typeof compound.ip === "string" ? compound.ip : "";
    const entry: ServerDatEntry = { name, ip };
    if (typeof compound.hidden === "number") {
      entry.hidden = compound.hidden !== 0;
    }
    if (typeof compound.acceptTextures === "number") {
      entry.acceptTextures = compound.acceptTextures !== 0;
    }
    if (typeof compound.icon === "string") {
      entry.icon = compound.icon;
    }
    result.push(entry);
  }
  return result;
}

export function serializeServersDat(servers: readonly ServerDatEntry[]): Buffer {
  const w = new NbtWriter();
  w.writeTagHeader(Tag.Compound, "");
  w.writeTagHeader(Tag.List, "servers");
  w.writeU8(Tag.Compound);
  w.writeI32(servers.length);

  for (const s of servers) {
    w.writeTagHeader(Tag.String, "name");
    w.writeString(s.name);
    w.writeTagHeader(Tag.String, "ip");
    w.writeString(s.ip);
    if (s.hidden !== undefined) {
      w.writeTagHeader(Tag.Byte, "hidden");
      w.writeI8(s.hidden ? 1 : 0);
    }
    if (s.acceptTextures !== undefined) {
      w.writeTagHeader(Tag.Byte, "acceptTextures");
      w.writeI8(s.acceptTextures ? 1 : 0);
    }
    if (s.icon !== undefined) {
      w.writeTagHeader(Tag.String, "icon");
      w.writeString(s.icon);
    }
    w.writeU8(Tag.End);
  }

  w.writeU8(Tag.End);
  return w.toBuffer();
}

function skipNbtPayload(buf: Buffer, offset: number, tagType: number, depth = 0): number {
  if (depth > 64) {
    throw new PrismMcpError("NBT_PARSE_ERROR", "NBT nesting depth exceeded limit (64).");
  }
  const ensure = (n: number) => {
    if (offset + n > buf.length) {
      throw new PrismMcpError("NBT_PARSE_ERROR", "Unexpected end of NBT buffer.");
    }
  };
  switch (tagType) {
    case Tag.Byte:
      ensure(1);
      return offset + 1;
    case Tag.Short:
      ensure(2);
      return offset + 2;
    case Tag.Int:
    case Tag.Float:
      ensure(4);
      return offset + 4;
    case Tag.Long:
    case Tag.Double:
      ensure(8);
      return offset + 8;
    case Tag.ByteArray: {
      ensure(4);
      const len = buf.readInt32BE(offset);
      if (len < 0) throw new PrismMcpError("NBT_PARSE_ERROR", "Negative ByteArray length.");
      ensure(4 + len);
      return offset + 4 + len;
    }
    case Tag.String: {
      ensure(2);
      const len = buf.readUInt16BE(offset);
      ensure(2 + len);
      return offset + 2 + len;
    }
    case Tag.List: {
      ensure(5);
      const elemType = buf.readUInt8(offset);
      const len = buf.readInt32BE(offset + 1);
      if (len < 0) throw new PrismMcpError("NBT_PARSE_ERROR", "Negative List length.");
      let pos = offset + 5;
      for (let i = 0; i < len; i++) {
        pos = skipNbtPayload(buf, pos, elemType, depth + 1);
      }
      return pos;
    }
    case Tag.Compound: {
      let pos = offset;
      while (true) {
        if (pos + 1 > buf.length) {
          throw new PrismMcpError("NBT_PARSE_ERROR", "Unexpected end of NBT compound.");
        }
        const t = buf.readUInt8(pos);
        pos += 1;
        if (t === Tag.End) return pos;
        if (pos + 2 > buf.length) {
          throw new PrismMcpError("NBT_PARSE_ERROR", "Unexpected end of NBT tag name.");
        }
        const nameLen = buf.readUInt16BE(pos);
        pos += 2 + nameLen;
        if (pos > buf.length) {
          throw new PrismMcpError("NBT_PARSE_ERROR", "Unexpected end of NBT tag name.");
        }
        pos = skipNbtPayload(buf, pos, t, depth + 1);
      }
    }
    case Tag.IntArray: {
      ensure(4);
      const len = buf.readInt32BE(offset);
      if (len < 0) throw new PrismMcpError("NBT_PARSE_ERROR", "Negative IntArray length.");
      ensure(4 + len * 4);
      return offset + 4 + len * 4;
    }
    case Tag.LongArray: {
      ensure(4);
      const len = buf.readInt32BE(offset);
      if (len < 0) throw new PrismMcpError("NBT_PARSE_ERROR", "Negative LongArray length.");
      ensure(4 + len * 8);
      return offset + 4 + len * 8;
    }
    default:
      throw new PrismMcpError("NBT_PARSE_ERROR", `Unknown NBT tag type: ${tagType}`);
  }
}

export function updateLevelDatName(raw: Buffer, newLevelName: string): Buffer {
  const isGzip = raw.length >= 2 && raw[0] === 0x1f && raw[1] === 0x8b;
  const data = isGzip ? zlib.gunzipSync(raw, { maxOutputLength: 32 * 1024 * 1024 }) : raw;

  if (data.length < 3 || data.readUInt8(0) !== Tag.Compound) {
    throw new PrismMcpError("NBT_PARSE_ERROR", "level.dat root must be TAG_Compound.");
  }
  const rootNameLen = data.readUInt16BE(1);
  let pos = 3 + rootNameLen;

  let dataEnd = -1;
  let levelNameStart = -1;
  let levelNameEnd = -1;

  while (pos < data.length) {
    const tagType = data.readUInt8(pos);
    pos += 1;
    if (tagType === Tag.End) break;
    const nameLen = data.readUInt16BE(pos);
    const name = data.toString("utf8", pos + 2, pos + 2 + nameLen);
    pos += 2 + nameLen;

    if (name === "Data" && tagType === Tag.Compound) {
      let innerPos = pos;
      while (innerPos < data.length) {
        const innerType = data.readUInt8(innerPos);
        if (innerType === Tag.End) {
          dataEnd = innerPos;
          break;
        }
        innerPos += 1;
        const innerNameLen = data.readUInt16BE(innerPos);
        const innerName = data.toString("utf8", innerPos + 2, innerPos + 2 + innerNameLen);
        const valStart = innerPos + 2 + innerNameLen;
        const valEnd = skipNbtPayload(data, valStart, innerType);
        if (innerName === "LevelName" && innerType === Tag.String) {
          levelNameStart = valStart;
          levelNameEnd = valEnd;
        }
        innerPos = valEnd;
      }
      break;
    }
    pos = skipNbtPayload(data, pos, tagType);
  }

  if (dataEnd === -1) {
    throw new PrismMcpError("NBT_PARSE_ERROR", "level.dat missing 'Data' compound tag.");
  }

  const nameUtf8 = Buffer.from(newLevelName, "utf8");
  if (nameUtf8.length > 0xffff) {
    throw new PrismMcpError("NBT_WRITE_ERROR", "Level name exceeds 65535 bytes.");
  }
  const encodedVal = Buffer.allocUnsafe(2 + nameUtf8.length);
  encodedVal.writeUInt16BE(nameUtf8.length, 0);
  nameUtf8.copy(encodedVal, 2);

  let updated: Buffer;
  if (levelNameStart !== -1 && levelNameEnd !== -1) {
    updated = Buffer.concat([data.subarray(0, levelNameStart), encodedVal, data.subarray(levelNameEnd)]);
  } else {
    const w = new NbtWriter();
    w.writeTagHeader(Tag.String, "LevelName");
    const entry = Buffer.concat([w.toBuffer(), encodedVal]);
    updated = Buffer.concat([data.subarray(0, dataEnd), entry, data.subarray(dataEnd)]);
  }

  return isGzip ? zlib.gzipSync(updated) : updated;
}
