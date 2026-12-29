import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

export function varint(value) {
  const out = []
  let n = value
  while (n >= 0x80) {
    out.push((n & 0x7f) | 0x80)
    n >>>= 7
  }
  out.push(n)
  return Buffer.from(out)
}

export function encodedKey(origin, key, sequence, type = 1) {
  const userKey = Buffer.concat([Buffer.from(`_${origin}`, "utf8"), Buffer.from([0]), Buffer.from(key, "latin1")])
  const trailer = Buffer.alloc(8)
  trailer[0] = type
  let seq = BigInt(sequence)
  for (let i = 1; i < 8; i += 1) {
    trailer[i] = Number(seq & 0xffn)
    seq >>= 8n
  }
  return Buffer.concat([userKey, trailer])
}

export function logRecord(entries, sequence = 1) {
  const header = Buffer.alloc(12)
  header.writeBigUInt64LE(BigInt(sequence), 0)
  header.writeUInt32LE(entries.length, 8)
  const chunks = [header]
  for (let i = 0; i < entries.length; i += 1) {
    const [tag, key, value] = entries[i]
    chunks.push(Buffer.from([tag]), varint(key.length), key)
    if (tag === 1) chunks.push(varint(value.length), value)
  }
  const batch = Buffer.concat(chunks)
  const record = Buffer.alloc(7)
  record.writeUInt16LE(batch.length, 4)
  record[6] = 2
  return Buffer.concat([record, batch])
}

export function profileWithStorage(entries, browser = "Chrome") {
  const base = mkdtempSync(join(tmpdir(), "freepi-browser-mount-"))
  const leveldb = join(base, browser, "Default", "Local Storage", "leveldb")
  mkdirSync(leveldb, { recursive: true })
  writeFileSync(join(leveldb, "000001.log"), Buffer.from(entries))
  return { base, root: join(base, browser) }
}
