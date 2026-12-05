export function archive(value: unknown, filename = "receipt.json") {
  return archiveText(JSON.stringify(value), filename);
}

export function archiveFiles(files: Record<string, string>) {
  const locals: Buffer[] = [];
  const directories: Buffer[] = [];
  let offset = 0;
  const entries = Object.entries(files);
  for (const [filename, value] of entries) {
    const content = Buffer.from(value);
    const name = Buffer.from(filename);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt32LE(content.length, 18);
    local.writeUInt32LE(content.length, 22);
    local.writeUInt16LE(name.length, 26);
    const directory = Buffer.alloc(46);
    directory.writeUInt32LE(0x02014b50, 0);
    directory.writeUInt32LE(content.length, 20);
    directory.writeUInt32LE(content.length, 24);
    directory.writeUInt16LE(name.length, 28);
    directory.writeUInt32LE(offset, 42);
    locals.push(local, name, content);
    directories.push(directory, name);
    offset += local.length + name.length + content.length;
  }
  const dirBuf = Buffer.concat(directories);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(dirBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, dirBuf, end]);
}

export function archiveText(value: string, filename = "receipt.json") {
  return archiveFiles({ [filename]: value });
}
