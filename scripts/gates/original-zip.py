#!/usr/bin/env python3
"""Local-only bounded extraction. Never downloads, rebuilds or modifies a ZIP."""
import hashlib
import os
from pathlib import Path
import re
import stat
import struct
import sys
import zipfile
import zlib

MIB = 1024 * 1024
MAX_ARCHIVE = 100 * MIB
MAX_FILE = 20 * MIB
MAX_FILES = 2000
MAX_ENTRIES = 4000
MAX_DEPTH = 16
CHUNK = 64 * 1024
PART = re.compile(r"[A-Za-z0-9_.@+-]{1,128}\Z")
MIGRATION = re.compile(r"[0-9]{4}_[-_a-z0-9]+\.sql\Z")


def require(value):
    if not value:
        raise ValueError("archive_invalid")


def hash_stream(source):
    source.seek(0)
    digest = hashlib.sha256()
    size = 0
    while True:
        data = source.read(CHUNK)
        if not data:
            break
        size += len(data)
        require(size <= MAX_ARCHIVE)
        digest.update(data)
    return size, digest.hexdigest()


def check_eocd(source, size):
    # Inspect the small fixed tail before ZipFile allocates central-directory
    # objects. No multipart or ZIP64 archive is needed within these bounds.
    length = min(65557, size)
    source.seek(size - length)
    tail = source.read(length)
    pos = tail.rfind(b"PK\x05\x06")
    require(pos >= 0 and pos + 22 <= len(tail))
    sig, disk, central_disk, on_disk, count, central_size, offset, comment = struct.unpack_from("<4s4H2IH", tail, pos)
    require(disk == central_disk == 0 and on_disk == count and 0 < count <= MAX_ENTRIES and
            central_size <= 4 * MIB and offset + central_size == size - length + pos and
            pos + 22 + comment == len(tail))
    return count


def check_extra(data):
    # Reject malformed extras and ZIP64 in either central or local metadata.
    while data:
        require(len(data) >= 4)
        field, length = struct.unpack_from("<HH", data)
        require(field != 1 and len(data) >= 4 + length)
        data = data[4 + length:]


def local_header(handle, info, boundary):
    require(0 <= info.header_offset < boundary and info.header_offset + 30 <= boundary)
    handle.seek(info.header_offset)
    header = handle.read(30)
    require(len(header) == 30)
    sig, version, flags, method, _time, _date, crc, compressed, size, filename_len, extra_len = struct.unpack("<4s5H3I2H", header)
    require(sig == b"PK\x03\x04" and version == info.extract_version and
            flags == info.flag_bits and method == info.compress_type and
            compressed != 0xffffffff and size != 0xffffffff)
    data_start = info.header_offset + 30 + filename_len + extra_len
    end = data_start + info.compress_size
    require(end <= boundary)
    require(handle.read(filename_len) == info.orig_filename.encode("ascii"))
    extra = handle.read(extra_len)
    require(len(extra) == extra_len)
    check_extra(extra)
    if flags & 8:
        require(crc in (0, info.CRC) and compressed in (0, info.compress_size) and size in (0, info.file_size))
        # Non-ZIP64 descriptor, with its optional signature. Check exact
        # declared values, never assume a descriptor from header flags alone.
        handle.seek(end)
        descriptor = handle.read(min(16, boundary - end))
        wanted = struct.pack("<III", info.CRC, info.compress_size, info.file_size)
        require(descriptor[:12] == wanted or descriptor[:16] == b"PK\x07\x08" + wanted)
    else:
        require((crc, compressed, size) == (info.CRC, info.compress_size, info.file_size))
    return data_start


def check_directory(handle, archive, info, data_start):
    require(info.file_size == 0 and info.CRC == 0)
    # ZipExtFile may short-circuit zero uncompressed bytes. Independently
    # require a valid empty stored/deflated stream and no trailing payload.
    require(0 <= info.compress_size <= 64)
    handle.seek(data_start)
    data = handle.read(info.compress_size)
    require(len(data) == info.compress_size)
    if info.compress_type == zipfile.ZIP_STORED:
        require(data == b"")
    else:
        inflater = zlib.decompressobj(-15)
        require(inflater.decompress(data, 1) == b"" and inflater.eof and
                not inflater.unused_data and not inflater.unconsumed_tail)
    with archive.open(info, "r") as incoming:
        require(incoming.read(1) == b"")


def permitted(parts, directory, kind):
    if kind != "release":
        return not directory and parts == ("receipt.json",)
    if parts == ("release.json",):
        return not directory
    if parts[0] == "migrations":
        return (directory and len(parts) == 1) or (not directory and len(parts) == 2 and MIGRATION.fullmatch(parts[1]))
    if parts[0] != "build":
        return False
    if len(parts) == 1:
        return directory
    if parts == ("build", "config.json"):
        return not directory
    if parts[1:3] == ("workers", "default"):
        if len(parts) == 3:
            return directory
        if parts[3] == "worker.config.json":
            return len(parts) == 4 and not directory
        if parts[3] in ("bundle", "assets"):
            return directory or len(parts) >= 5
    return directory and parts == ("build", "workers")


def extract(source, root, kind, expected_size, expected_hash):
    require(kind in ("release", "staging", "production"))
    limit = MAX_ARCHIVE if kind == "release" else 512 * 1024
    expanded_limit = MAX_ARCHIVE if kind == "release" else 64 * 1024
    require(0 < expected_size <= limit and re.fullmatch(r"[a-f0-9]{64}", expected_hash))
    root = Path(root)
    require(root.is_dir() and not root.is_symlink() and root.stat().st_mode & 0o077 == 0)
    target = root / kind
    require(not target.exists() and not target.is_symlink())
    fd = os.open(source, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(fd, "rb") as handle:
        require(stat.S_ISREG(os.fstat(handle.fileno()).st_mode))
        require(hash_stream(handle) == (expected_size, expected_hash))
        count = check_eocd(handle, expected_size)
        with zipfile.ZipFile(handle, "r") as archive:
            entries = archive.infolist()
            require(len(entries) == count)
            offsets = sorted(info.header_offset for info in entries)
            require(len(set(offsets)) == count and offsets[-1] < archive.start_dir)
            boundaries = dict(zip(offsets, offsets[1:] + [archive.start_dir]))
            paths, explicit, files, total = {}, set(), [], 0
            for info in entries:
                name = info.filename
                require(name == info.orig_filename and "\\" not in name and "\x00" not in name and not name.startswith("/"))
                directory = info.is_dir()
                parts = tuple((name[:-1] if directory else name).split("/"))
                require(1 <= len(parts) <= MAX_DEPTH and all(PART.fullmatch(p) and p not in (".", "..") for p in parts)
                        and permitted(parts, directory, kind))
                require(info.volume == 0 and info.compress_type in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED) and
                        not (info.flag_bits & ~(0x800 | 0x8 | 0x6)))
                check_extra(info.extra)
                data_start = local_header(handle, info, boundaries[info.header_offset])
                mode = stat.S_IFMT(info.external_attr >> 16)
                require(mode in ((0, stat.S_IFDIR) if directory else (0, stat.S_IFREG)))
                require(not (info.external_attr & 0x400))  # DOS reparse point
                require(directory == bool(info.external_attr & 0x10) or (directory and info.create_system == 3))
                if directory:
                    check_directory(handle, archive, info, data_start)
                else:
                    require(0 <= info.file_size <= min(MAX_FILE, expanded_limit) and 0 <= info.compress_size <= expected_size)
                    total += info.file_size
                    files.append((info, parts))
                    require(len(files) <= MAX_FILES and total <= expanded_limit)
                for i in range(1, len(parts)+1):
                    actual = parts[:i]
                    folded = tuple(p.lower() for p in actual)
                    is_dir = i < len(parts) or directory
                    if folded in paths:
                        require(paths[folded] == (actual, is_dir))
                    else:
                        paths[folded] = (actual, is_dir)
                full = tuple(p.lower() for p in parts)
                require(full not in explicit)
                explicit.add(full)
            require(files and (kind == "release" or len(files) == 1))
            target.mkdir(mode=0o700)
            for info, parts in files:
                destination = target.joinpath(*parts)
                destination.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
                seen = 0
                with archive.open(info, "r") as incoming, destination.open("xb") as outgoing:
                    os.fchmod(outgoing.fileno(), 0o600)
                    while True:
                        block = incoming.read(CHUNK)
                        if not block:
                            break
                        seen += len(block)
                        require(seen <= info.file_size)
                        outgoing.write(block)
                require(seen == info.file_size)  # full read enforces ZIP CRC
        require(hash_stream(handle) == (expected_size, expected_hash))
    return target


if __name__ == "__main__":
    try:
        require(len(sys.argv) == 6)
        extract(sys.argv[1], sys.argv[2], sys.argv[3], int(sys.argv[4]), sys.argv[5])
    except Exception:
        print("original_archive_invalid", file=sys.stderr)
        sys.exit(1)
