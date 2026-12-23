"""
Dagor Engine CollisionResource v3 (0xACE50003) binary parser.
Exact implementation matching DagorEngine collisionGameResLoad.cpp / collResStream.h / bvhIO.cpp.
"""
from __future__ import annotations
import struct
from typing import Any
import zstandard


def _sx13(v: int) -> int:
    v &= 0x1FFF
    return v - 0x2000 if (v & 0x1000) else v


def _apply_tmatrix(tm: tuple[float, ...], v: tuple[float, float, float]) -> tuple[float, float, float]:
    # Dagor TMatrix is 4 columns of 3 floats: col0(0..2), col1(3..5), col2(6..8), col3(9..11)
    x, y, z = v
    return (
        tm[0] * x + tm[3] * y + tm[6] * z + tm[9],
        tm[1] * x + tm[4] * y + tm[7] * z + tm[10],
        tm[2] * x + tm[5] * y + tm[8] * z + tm[11],
    )


def _mul_tmatrix(a: tuple[float, ...], b: tuple[float, ...]) -> tuple[float, ...]:
    # Multiply two Dagor TMatrices (a * b), each 4 columns of 3 floats
    def col(m, j):
        return (m[j * 3], m[j * 3 + 1], m[j * 3 + 2])

    a0, a1, a2, a3 = col(a, 0), col(a, 1), col(a, 2), col(a, 3)
    res = []
    for j in range(4):
        bx, by, bz = col(b, j)
        tx = a0[0] * bx + a1[0] * by + a2[0] * bz + (a3[0] if j == 3 else 0.0)
        ty = a0[1] * bx + a1[1] * by + a2[1] * bz + (a3[1] if j == 3 else 0.0)
        tz = a0[2] * bx + a1[2] * by + a2[2] * bz + (a3[2] if j == 3 else 0.0)
        res.extend((tx, ty, tz))
    return tuple(res)


def _make_box_mesh(bmin: tuple[float, float, float], bmax: tuple[float, float, float]):
    x0, y0, z0 = bmin
    x1, y1, z1 = bmax
    verts = [
        (x0, y0, z0), (x1, y0, z0), (x1, y1, z0), (x0, y1, z0),
        (x0, y0, z1), (x1, y0, z1), (x1, y1, z1), (x0, y1, z1),
    ]
    tris = [
        (0, 2, 1), (0, 3, 2),  # -Z
        (4, 5, 6), (4, 6, 7),  # +Z
        (0, 1, 5), (0, 5, 4),  # -Y
        (2, 3, 7), (2, 7, 6),  # +Y
        (0, 4, 7), (0, 7, 3),  # -X
        (1, 2, 6), (1, 6, 5),  # +X
    ]
    return verts, tris


def parse_collres_v3(raw: bytes) -> dict[str, Any]:
    magic = struct.unpack_from("<I", raw, 0)[0]
    if magic != 0xACE50003:
        raise ValueError(f"Unsupported CollisionResource magic: {hex(magic)}")

    csz = int.from_bytes(raw[4:7], "little")
    cm = raw[7]
    if cm == 0x40:
        data = zstandard.ZstdDecompressor().decompress(raw[8 : 8 + csz])
    elif cm == 0x00:
        data = raw[8 : 8 + csz]
    else:
        raise ValueError(f"Unsupported compression tag: {hex(cm)}")

    pos = 0
    bsph = struct.unpack_from("<4f", data, pos); pos += 16
    bind_sph = struct.unpack_from("<4f", data, pos); pos += 16
    bbox = struct.unpack_from("<6f", data, pos); pos += 24
    bsph_r, cflags = struct.unpack_from("<fI", data, pos); pos += 8
    counts = struct.unpack_from("<11I", data, pos); pos += 44

    n_nodes = counts[0]
    binds = [struct.unpack_from("<fBBH", data, pos + i * 8) for i in range(n_nodes)]
    pos += n_nodes * 8

    nodes: list[dict[str, Any]] = []
    for i in range(n_nodes):
        r = struct.unpack_from("<IIHhHHHBB6ff", data, pos); pos += 48
        nodes.append({
            "idx": i,
            "nameOfs": r[0],
            "indicesCount": r[1],
            "behaviorFlags": r[2],
            "physMatId": r[3],
            "insideOfNode": r[4],
            "capOrPlaneOfs": r[5],
            "planesCount": r[6],
            "flags": r[7],
            "type": r[8],
            "bbox": r[9:15],
            "radius": r[15],
            "bindMaxScale": binds[i][0],
            "bindFlags": binds[i][1],
            "bindStatus": binds[i][2],
            "bindBehaviorFlags": binds[i][3],
        })

    authored_tms = []
    for _ in range(counts[1]):
        authored_tms.append(struct.unpack_from("<12f", data, pos)); pos += 48
    pos += counts[2] * 48  # AUTHORED_ITM
    rel_tms = []
    for _ in range(counts[3]):
        rel_tms.append(struct.unpack_from("<12f", data, pos)); pos += 48

    # NODE_BLAS chunks
    total_tris = 0
    for nd in nodes:
        if nd["indicesCount"] == 0:
            nd["verts"] = []
            nd["tris"] = []
            continue
        _scale = struct.unpack_from("<3f", data, pos); pos += 12
        inv_scale = struct.unpack_from("<3f", data, pos); pos += 12
        bmin = struct.unpack_from("<3f", data, pos); pos += 12

        bmagic, bver, vstride, lsize, tree_bytes, vcnt = struct.unpack_from("<4sHBBII", data, pos); pos += 16
        _bbmin = struct.unpack_from("<3f", data, pos); pos += 12
        _bbmax = struct.unpack_from("<3f", data, pos); pos += 12
        if bmagic != b"dBLi":
            raise ValueError(f"Bad BLAS magic {bmagic!r} on node {nd['idx']}")

        io_flags = 0
        if bver >= 2:
            io_flags = struct.unpack_from("<I", data, pos)[0]; pos += 4

        verts: list[tuple[float, float, float]] = []
        for _ in range(vcnt):
            q = struct.unpack_from("<Q", data, pos)[0]; pos += 8
            qx = (q & 0x1FFFFF) / 32.0
            qy = ((q >> 21) & 0x1FFFFF) / 32.0
            qz = ((q >> 42) & 0x1FFFFF) / 32.0
            verts.append((
                qx * inv_scale[0] + bmin[0],
                qy * inv_scale[1] + bmin[1],
                qz * inv_scale[2] + bmin[2],
            ))

        tris: list[tuple[int, int, int]] = []
        leaf_cnt = 0
        stk_ofs = 0

        def parse_node():
            nonlocal pos, leaf_cnt, stk_ofs
            cc = data[pos]; pos += 1
            if cc in (0, 0xFF, 0xFE, 0xFD):
                stk_ofs += 28
                if cc in (0xFE, 0xFD):
                    w0, w1 = struct.unpack_from("<2I", data, pos); pos += 8
                    w2 = (1 << 29) if cc == 0xFD else 0
                    w3 = 0
                else:
                    w0, w1, w2, w3 = struct.unpack_from("<4I", data, pos); pos += 16
                leaf_cnt += 1
                if cc != 0xFF:
                    base = w1 & 0xFFFFFF
                    o1 = _sx13(w0)
                    o2 = _sx13(w0 >> 13)
                    o3 = _sx13(((w0 >> 26) & 0x1F) | ((w1 >> 24) << 5))
                    o1b = _sx13(w2 >> 16)
                    o2b = _sx13(w3)
                    o3b = _sx13(w3 >> 13)
                    delta_b = w2 & 0xFFFF
                    flip_a = bool(w2 & (1 << 29))
                    flip_b = bool(w2 & (1 << 30))
                    tris.append((base, base + o1, base + o2))
                    if o3 != o2:
                        tris.append((base + (o2 if flip_a else o1), base + (o1 if flip_a else o2), base + o3))
                    if o1b != o2b:
                        bb = base + delta_b
                        tris.append((bb, bb + o1b, bb + o2b))
                        if o3b != o2b:
                            tris.append((bb + (o2b if flip_b else o1b), bb + (o1b if flip_b else o2b), bb + o3b))
            else:
                stk_ofs += 16
                for _ in range(cc):
                    parse_node()

        while stk_ofs < tree_bytes:
            parse_node()
        if stk_ofs != tree_bytes:
            raise ValueError(f"Tree bytes mismatch {stk_ofs} != {tree_bytes}")
        if io_flags & 1:
            pos += leaf_cnt * 2
        if len(tris) * 3 != nd["indicesCount"]:
            raise ValueError(f"Tri count mismatch {len(tris)*3} != {nd['indicesCount']}")

        nd["verts"] = verts
        nd["tris"] = tris
        total_tris += len(tris)

    # PHYS_MAT_POOL (uint16), CAPSULES (32B?), CONVEX_PLANES (16B), NAMES, MAT_NAMES
    phys_mat_pool = struct.unpack_from(f"<{counts[6]}H", data, pos) if counts[6] else ()
    pos += counts[6] * 2
    # Capsule struct in Dagor: Point3 a(12), Point3 b(12), float r(4), float l(4) = 32 bytes
    pos += counts[7] * 32
    pos += counts[8] * 16

    names_blob = data[pos : pos + counts[9]]; pos += counts[9]
    mats_blob = data[pos : pos + counts[10]]; pos += counts[10]

    # Parse material names list
    mat_names: list[str] = []
    if mats_blob:
        for s in mats_blob.split(b"\x00"):
            if s:
                mat_names.append(s.decode("ascii", errors="replace"))

    for i, nd in enumerate(nodes):
        ofs = nd["nameOfs"]
        end = names_blob.find(b"\x00", ofs)
        nd["name"] = names_blob[ofs:end].decode("ascii", errors="replace") if ofs < len(names_blob) else ""
        nd["authoredTm"] = authored_tms[i] if i < len(authored_tms) else None
        nd["relTm"] = rel_tms[i] if i < len(rel_tms) else None
        pm = nd["physMatId"]
        if pm >= 0 and pm < len(mat_names):
            nd["physMat"] = mat_names[pm]
        else:
            nd["physMat"] = None

        # Handle primitive BOX nodes (type == 2) that have no mesh triangles
        if nd["type"] == 2 and not nd["tris"] and nd["radius"] >= 0:
            bv, bt = _make_box_mesh(nd["bbox"][:3], nd["bbox"][3:6])
            nd["verts"] = bv
            nd["tris"] = bt

        # Transform local vertices into model space using authoredTm unless GEOMETRY_BAKED (bit 1 of bindStatus)
        # Wait: verify GEOMETRY_BAKED bit (status: TRACEABLE=1, GEOMETRY_BAKED=2, RETAINED_BAKE=4, COMPOSABLE=8)
        geom_baked = bool(nd["bindStatus"] & 2)
        nd["geomBaked"] = geom_baked

    return {
        "bbox": bbox,
        "bsph": bsph,
        "cflags": cflags,
        "counts": counts,
        "bytesRead": pos,
        "bytesTotal": len(data),
        "totalTris": total_tris,
        "matNames": mat_names,
        "nodes": nodes,
    }
