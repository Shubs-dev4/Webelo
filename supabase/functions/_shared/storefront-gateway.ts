export function createGatewayZip(routes: { store_slug: string; netlify_url: string }[] = []) {
  const encoder = new TextEncoder();
  const redirects = routes.flatMap(({ store_slug, netlify_url }) => {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*-[0-9a-f]{8}$/.test(store_slug)) {
      throw new Error("A storefront route has an invalid slug.");
    }
    let upstream: URL;
    try {
      upstream = new URL(netlify_url);
    } catch {
      throw new Error("A storefront route has an invalid deployment URL.");
    }
    if (upstream.protocol !== "https:" || !upstream.hostname.endsWith(".netlify.app")) {
      throw new Error("A storefront route has an invalid deployment URL.");
    }
    const origin = upstream.origin;
    return [
      `/${store_slug} ${origin}/ 200!`,
      `/${store_slug}/ ${origin}/ 200!`,
      `/${store_slug}/* ${origin}/:splat 200!`,
    ];
  }).join("\n");
  const files = [
    {
      name: "index.html",
      content: "<!doctype html><html lang=\"en\"><meta charset=\"utf-8\"><title>Shipify storefronts</title><body>Open a published store URL to continue.</body></html>",
    },
    {
      name: "_redirects",
      content: redirects ? `${redirects}\n` : "",
    },
  ];

  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let crc = n;
    for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    crcTable[n] = crc >>> 0;
  }
  const crc32 = (data: Uint8Array) => {
    let crc = -1;
    for (const byte of data) crc = crcTable[(crc ^ byte) & 255] ^ (crc >>> 8);
    return (~crc) >>> 0;
  };
  const local: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;

  for (const file of files) {
    const name = encoder.encode(file.name);
    const data = encoder.encode(file.content);
    const crc = crc32(data);
    const header = new DataView(new ArrayBuffer(30));
    header.setUint32(0, 0x04034b50, true);
    header.setUint16(4, 20, true);
    header.setUint32(14, crc, true);
    header.setUint32(18, data.length, true);
    header.setUint32(22, data.length, true);
    header.setUint16(26, name.length, true);
    local.push(new Uint8Array(header.buffer), name, data);

    const directory = new DataView(new ArrayBuffer(46));
    directory.setUint32(0, 0x02014b50, true);
    directory.setUint16(4, 20, true);
    directory.setUint16(6, 20, true);
    directory.setUint32(16, crc, true);
    directory.setUint32(20, data.length, true);
    directory.setUint32(24, data.length, true);
    directory.setUint16(28, name.length, true);
    directory.setUint32(42, offset, true);
    central.push(new Uint8Array(directory.buffer), name);
    offset += 30 + name.length + data.length;
  }

  const centralSize = central.reduce((sum, part) => sum + part.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length, true);
  end.setUint16(10, files.length, true);
  end.setUint32(12, centralSize, true);
  end.setUint32(16, offset, true);
  const parts = [...local, ...central, new Uint8Array(end.buffer)];
  const result = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let position = 0;
  for (const part of parts) {
    result.set(part, position);
    position += part.length;
  }
  return result;
}
