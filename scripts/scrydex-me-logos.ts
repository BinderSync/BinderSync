// Point ME-era sets whose logo/symbol still sit on the 503ing tcgdex CDN
// at scrydex's image host instead (tcgdex itself now serves scrydex URLs
// for the newest sets). Scrydex answers 200 with a fixed placeholder for
// unknown ids, so a candidate counts only when its bytes differ from the
// placeholder. The nightly mirror then copies them into R2.
// Usage: DATABASE_URL=<url> npx tsx scripts/scrydex-me-logos.ts
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../app/generated/prisma/client.js";

const HOST = "https://images.scrydex.com/pokemon";

async function fetchBytes(url: string): Promise<Buffer | null> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(20000) });
    return res.ok ? Buffer.from(await res.arrayBuffer()) : null;
  } catch {
    return null;
  }
}

async function main() {
  const prisma = new PrismaClient({
    adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }),
  });
  const placeholder = await fetchBytes(`${HOST}/zzz-does-not-exist-logo/logo`);
  if (!placeholder) throw new Error("couldn't fetch scrydex placeholder");

  const sets = await prisma.set.findMany({
    where: {
      id: { startsWith: "me" },
      OR: [
        { logoUrl: { contains: "assets.tcgdex.net" } },
        { symbolUrl: { contains: "assets.tcgdex.net" } },
        { logoUrl: null },
        { symbolUrl: null },
      ],
    },
    select: { id: true, name: true, logoUrl: true, symbolUrl: true },
  });

  let changed = 0;
  for (const set of sets) {
    // tcgdex "me05" / "me02.5" → scrydex "me5" / "me2.5"
    const sid = set.id.replace(/^me0+(?=\d)/, "me");
    const data: { logoUrl?: string; symbolUrl?: string } = {};
    for (const [field, kind] of [["logoUrl", "logo"], ["symbolUrl", "symbol"]] as const) {
      const cur = set[field];
      if (cur && !cur.includes("assets.tcgdex.net")) continue; // already fine
      const url = `${HOST}/${sid}-${kind}/${kind}`;
      const body = await fetchBytes(url);
      if (!body || body.equals(placeholder)) continue;
      data[field] = url;
    }
    if (Object.keys(data).length) {
      await prisma.set.update({ where: { id: set.id }, data });
      console.log(`${set.id} (${set.name}): ${Object.keys(data).join(", ")} → scrydex`);
      changed++;
    }
  }
  console.log(`Done. Updated ${changed}/${sets.length} sets.`);
  await prisma.$disconnect();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
