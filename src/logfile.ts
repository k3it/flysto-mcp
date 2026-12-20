// ZIP helpers. FlySto wants uploads as a ZIP with exactly one log file inside.
import { zipSync, unzipSync } from "fflate";

export function isZip(bytes: Uint8Array): boolean {
  return bytes.length > 3 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
}

export function zipOne(name: string, bytes: Uint8Array): Uint8Array {
  return zipSync({ [name]: bytes }, { level: 6 });
}

export function unzipFiles(zip: Uint8Array): { name: string; bytes: Uint8Array }[] {
  return Object.entries(unzipSync(zip))
    .filter(([name]) => !name.endsWith("/"))
    .map(([name, bytes]) => ({ name, bytes }));
}

// Avionics CSVs are ASCII in practice; latin1 maps bytes 1:1, so trimming never alters row content.
export function bytesToText(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("latin1");
}

export function textToBytes(text: string): Uint8Array {
  return new Uint8Array(Buffer.from(text, "latin1"));
}
