"""Validate the embedded Windows request for normal integrity and per-monitor DPI."""
from pathlib import Path
import struct
import xml.etree.ElementTree as ET


def check_manifest(executable):
    data = Path(executable).read_bytes()
    pe = struct.unpack_from("<I", data, 0x3c)[0]
    if data[pe:pe + 4] != b"PE\0\0":
        raise ValueError("Not a PE executable")
    sections = struct.unpack_from("<H", data, pe + 6)[0]
    optional_size = struct.unpack_from("<H", data, pe + 20)[0]
    optional = pe + 24
    if struct.unpack_from("<H", data, optional)[0] != 0x20b or optional_size < 136:
        raise ValueError("Expected a PE32+ optional header")
    resource_rva, resource_size = struct.unpack_from("<II", data, optional + 112 + 2 * 8)
    table = optional + optional_size

    def offset(rva, size):
        for i in range(sections):
            address, raw_size, raw = struct.unpack_from("<III", data, table + 40 * i + 12)
            delta = rva - address
            if 0 <= delta and delta + size <= raw_size and raw + delta + size <= len(data):
                return raw + delta
        raise ValueError("PE resource outside section data")

    base = offset(resource_rva, resource_size)

    def entries(relative):
        if relative + 16 > resource_size:
            raise ValueError("Invalid PE resource directory")
        named, numbered = struct.unpack_from("<HH", data, base + relative + 12)
        count = named + numbered
        if count > 4096 or relative + 16 + count * 8 > resource_size:
            raise ValueError("Invalid PE resource entry count")
        return [struct.unpack_from("<II", data, base + relative + 16 + 8 * i) for i in range(count)]

    def directory(fields, wanted):
        for key, value in fields:
            if key == wanted and value & 0x80000000:
                return value & 0x7fffffff
        raise ValueError("Missing application manifest")

    langs = entries(directory(entries(directory(entries(0), 24)), 1))
    if not langs:
        raise ValueError("No manifest language")
    for _, record in langs:
        if record & 0x80000000 or record + 16 > resource_size:
            raise ValueError("Invalid manifest leaf")
        rva, size = struct.unpack_from("<II", data, base + record)
        if not 0 < size <= 1024 * 1024:
            raise ValueError("Invalid manifest length")
        start = offset(rva, size)
        xml = ET.fromstring(data[start:start + size])
        level = xml.findall(".//{urn:schemas-microsoft-com:asm.v3}requestedExecutionLevel")
        if len(level) != 1 or level[0].get("level") != "asInvoker" or level[0].get("uiAccess") != "false":
            raise ValueError("Windows driver must run asInvoker with uiAccess=false")
        dpi = xml.find(".//{http://schemas.microsoft.com/SMI/2016/WindowsSettings}dpiAwareness")
        if dpi is None or "permonitorv2" not in (dpi.text or "").lower().split(","):
            raise ValueError("Windows driver must declare PerMonitorV2")
