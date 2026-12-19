#!/usr/bin/env python3
"""Extract files from a Godot PCK chunk layout given a directory-index JSON.

Directory entries JSON is a list of {path, offset, size}; offsets may need a
base adjustment for the export (the 2026 portal PCK used --base 0x70 with 16 MiB
chunks). Chunks are raw bytes (gunzip .gz parts first) named part-XXX.bin.
"""
import argparse, json, os, sys

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('entries', help='JSON list of {path, offset, size} directory entries')
    ap.add_argument('--chunks-dir', required=True)
    ap.add_argument('--out', required=True)
    ap.add_argument('--base', default='0', help='offset base added to each entry (e.g. 0x70), default 0')
    ap.add_argument('--chunk-size', type=int, default=16 * 1024 * 1024)
    ap.add_argument('--prefix', action='append', default=[], help='only extract paths starting with this prefix (repeatable)')
    a = ap.parse_args()
    base = int(a.base, 0)
    entries = json.load(open(a.entries))
    chunks = {}
    for name in os.listdir(a.chunks_dir):
        if name.startswith('part-') and name.endswith('.bin'):
            idx = int(name[5:-4])
        elif name.startswith('part') and name.endswith('.bin'):
            idx = int(name[4:-4])
        else:
            continue
        chunks[idx] = open(os.path.join(a.chunks_dir, name), 'rb').read()
    n = 0
    for e in entries:
        path = e['path'].lstrip('/')
        if a.prefix and not any(path.startswith(p) for p in a.prefix):
            continue
        off = base + int(e['offset']); size = int(e['size']); ci = off // a.chunk_size
        ch = chunks.get(ci)
        if ch is None or off % a.chunk_size + size > len(ch):
            continue
        outp = os.path.join(a.out, path)
        os.makedirs(os.path.dirname(outp), exist_ok=True)
        open(outp, 'wb').write(ch[off % a.chunk_size: off % a.chunk_size + size])
        n += 1
    print(f'extracted {n} files into {a.out}')

if __name__ == '__main__':
    main()
