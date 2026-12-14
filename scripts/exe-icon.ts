/**
 * Makes every icon group in a Windows executable the one `--windows-icon` wrote.
 *
 * `bun build --compile --windows-icon` adds the .ico's group and its images, but keeps the
 * named group Bun's own executable carries, which lists one 256 px image under icon id 1.
 * Our .ico's first image (16 px) now holds that id, and Explorer shows the named group first,
 * so the file's icon was the 16 px K blown up to 48. Each group's data entry is pointed at the
 * fullest group's data, a change of eight bytes per group, before the executable is signed.
 */
import { readFileSync, writeFileSync } from 'node:fs';

const RT_ICON = 3;
const RT_GROUP_ICON = 14;

interface Group {
  /** Where its IMAGE_RESOURCE_DATA_ENTRY is in the file. */
  entry: number;
  rva: number;
  size: number;
  /** Each image's side (0 for 256) and icon id. */
  images: { side: number; id: number }[];
}

function groups(file: Buffer): { groups: Group[]; icons: Map<number, number> } {
  const pe = file.readUInt32LE(0x3c);
  if (file.readUInt32LE(pe) !== 0x4550) throw new Error('Not a PE file.');
  const sectionCount = file.readUInt16LE(pe + 6);
  const optional = pe + 24;
  const dataDirectories = optional + (file.readUInt16LE(optional) === 0x20b ? 112 : 96);
  const rsrcRva = file.readUInt32LE(dataDirectories + 2 * 8);
  const sectionTable = optional + file.readUInt16LE(pe + 20);
  const sections = Array.from({ length: sectionCount }, (_, i) => {
    const at = sectionTable + 40 * i;
    return { va: file.readUInt32LE(at + 12), size: Math.max(file.readUInt32LE(at + 8), file.readUInt32LE(at + 16)), raw: file.readUInt32LE(at + 20) };
  });
  const offset = (rva: number) => {
    const section = sections.find((s) => rva >= s.va && rva < s.va + s.size);
    if (!section) throw new Error(`RVA ${rva} is in no section.`);
    return rva - section.va + section.raw;
  };
  const base = offset(rsrcRva);
  /** A directory's entries: id (or name offset) and where it points. */
  const entries = (dir: number) => {
    const count = file.readUInt16LE(base + dir + 12) + file.readUInt16LE(base + dir + 14);
    return Array.from({ length: count }, (_, i) => {
      const at = base + dir + 16 + 8 * i;
      return { id: file.readUInt32LE(at), to: file.readUInt32LE(at + 4) };
    });
  };
  /** Every leaf under a type: its data entry's file offset. */
  const leaves = (type: number) => {
    const top = entries(0).find((e) => e.id === type);
    if (!top) return [];
    const out: { id: number; entry: number }[] = [];
    for (const name of entries(top.to & 0x7fffffff)) {
      for (const language of entries(name.to & 0x7fffffff)) out.push({ id: name.id, entry: base + language.to });
    }
    return out;
  };
  const icons = new Map<number, number>();
  for (const leaf of leaves(RT_ICON)) icons.set(leaf.id, file.readUInt32LE(leaf.entry + 4));
  const found = leaves(RT_GROUP_ICON).map(({ entry }) => {
    const rva = file.readUInt32LE(entry);
    const size = file.readUInt32LE(entry + 4);
    const data = offset(rva);
    const images = Array.from({ length: file.readUInt16LE(data + 4) }, (_, i) => ({
      side: file[data + 6 + 14 * i]!,
      id: file.readUInt16LE(data + 6 + 14 * i + 12),
    }));
    return { entry, rva, size, images };
  });
  return { groups: found, icons };
}

/** Points every icon group of the executable at its fullest one; throws if any still differs. */
export function fixExeIcon(path: string): void {
  const file = readFileSync(path);
  const { groups: found, icons } = groups(file);
  if (!found.length) throw new Error(`${path} has no icon.`);
  const ours = found.reduce((a, b) => (b.images.length > a.images.length ? b : a));
  for (const group of found) {
    file.writeUInt32LE(ours.rva, group.entry);
    file.writeUInt32LE(ours.size, group.entry + 4);
  }
  writeFileSync(path, file);
  const check = groups(readFileSync(path));
  if (check.groups.some((g) => g.rva !== ours.rva || g.size !== ours.size)) throw new Error(`${path}: an icon group still differs.`);
  const missing = ours.images.filter((image) => !icons.has(image.id));
  if (missing.length) throw new Error(`${path}: icon ids ${missing.map((m) => m.id).join(', ')} are missing.`);
}

if (import.meta.main) {
  const path = process.argv[2];
  if (!path) throw new Error('Usage: bun scripts/exe-icon.ts <file.exe>');
  fixExeIcon(path);
  console.log(`${path}: one icon group`);
}
