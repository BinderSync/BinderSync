/**
 * Mirror card scans and set logos/symbols into our own Cloudflare R2 bucket,
 * then rewrite DB URLs to the public mirror domain. Idempotent: only touches
 * rows whose URLs still point at external hosts, so it can run nightly to
 * pick up new sets, and re-run after an outage to fill gaps.
 *
 * Download strategy per card: try the stored URL's host first; if that fails
 * (e.g. tcgdex CDN outage), fall back to pokemontcg.io's scan for the same
 * card. Cards with no reachable source are skipped and retried next run.
 *
 * Env: R2_ENDPOINT, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET,
 *      R2_PUBLIC_URL (e.g. https://images.bindersync.com), DATABASE_URL
 * Usage: npx tsx -r dotenv/config scripts/mirror-images.ts [--limit=N]
 */
import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../app/generated/prisma/client.js";
import { resolvePtcgSetId, fetchPtcgSetPrices, type PtcgPrice } from "../lib/pokemontcg.js";

const ENDPOINT = process.env.R2_ENDPOINT?.trim();
const BUCKET = process.env.R2_BUCKET?.trim() || "bindersync-images";
const PUBLIC_URL = (process.env.R2_PUBLIC_URL?.trim() || "https://images.bindersync.com").replace(/\/$/, "");

if (!ENDPOINT || !process.env.R2_ACCESS_KEY_ID || !process.env.R2_SECRET_ACCESS_KEY) {
  console.error("Missing R2_ENDPOINT / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY");
  process.exit(1);
}

const s3 = new S3Client({
  region: "auto",
  endpoint: ENDPOINT,
  credentials: {
    accessKeyId: process.env.R2_ACCESS_KEY_ID!,
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY!,
  },
});

const limitArg = process.argv.find((a) => a.startsWith("--limit="));
const LIMIT = limitArg ? parseInt(limitArg.slice(8), 10) : Infinity;

const EXT_TYPE: Record<string, string> = {
  webp: "image/webp",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
};

function extOf(url: string): string {
  const m = url.match(/\.(webp|png|jpe?g)(\?|$)/i);
  return m ? m[1].toLowerCase() : "webp";
}

async function download(url: string): Promise<Buffer | null> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(30000) });
      if (res.ok) return Buffer.from(await res.arrayBuffer());
      if (res.status === 404) return null; // permanent — don't retry
    } catch {}
    await new Promise((r) => setTimeout(r, 1500));
  }
  return null;
}

async function upload(key: string, body: Buffer, ext: string): Promise<void> {
  await s3.send(
    new PutObjectCommand({
      Bucket: BUCKET,
      Key: key,
      Body: body,
      ContentType: EXT_TYPE[ext] ?? "application/octet-stream",
      CacheControl: "public, max-age=31536000, immutable",
    })
  );
}

/** high/low source URLs for a card's stored external URL. */
function variantUrls(url: string): { high: string; low: string } {
  if (/_hires\.png$/.test(url)) return { high: url, low: url.replace(/_hires\.png$/, ".png") };
  if (/\/high\.webp$/.test(url)) return { high: url, low: url.replace(/\/high\.webp$/, "/low.webp") };
  return { high: url, low: url };
}

async function main() {
  const prisma = new PrismaClient({
    adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }),
  });

  // --- Sets: logos & symbols ---
  const sets = await prisma.set.findMany({
    where: {
      OR: [
        { logoUrl: { not: null, startsWith: "http" }, NOT: { logoUrl: { startsWith: PUBLIC_URL } } },
        { symbolUrl: { not: null, startsWith: "http" }, NOT: { symbolUrl: { startsWith: PUBLIC_URL } } },
      ],
    },
    select: { id: true, name: true, logoUrl: true, symbolUrl: true },
  });
  console.log(`${sets.length} sets with external logo/symbol`);
  let setOk = 0;
  for (const set of sets) {
    const data: { logoUrl?: string; symbolUrl?: string } = {};
    for (const kind of ["logoUrl", "symbolUrl"] as const) {
      const src = set[kind];
      if (!src || src.startsWith(PUBLIC_URL)) continue;
      // tcgdex set assets are stored extension-less — fetch as .webp.
      // Other extension-less hosts (e.g. images.scrydex.com) reject added
      // extensions: fetch as-is and sniff the format from the bytes.
      const bare = !/\.(webp|png|jpe?g)$/i.test(src);
      const fetchUrl = bare && src.includes("assets.tcgdex.net") ? `${src}.webp` : src;
      const body = await download(fetchUrl);
      if (!body) continue;
      const ext = /\.(webp|png|jpe?g)$/i.test(fetchUrl)
        ? extOf(fetchUrl)
        : body.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))
          ? "png"
          : body.subarray(6, 10).toString("ascii") === "JFIF"
            ? "jpg"
            : "webp";
      const key = `sets/${set.id}/${kind === "logoUrl" ? "logo" : "symbol"}.${ext}`;
      await upload(key, body, ext);
      data[kind] = `${PUBLIC_URL}/${key}`;
    }
    if (Object.keys(data).length) {
      await prisma.set.update({ where: { id: set.id }, data });
      setOk++;
    }
  }
  console.log(`Mirrored assets for ${setOk} sets`);

  // --- Cards ---
  const cards = await prisma.card.findMany({
    where: {
      imageUrl: { not: null, startsWith: "http" },
      NOT: { imageUrl: { startsWith: PUBLIC_URL } },
    },
    select: { id: true, number: true, setId: true, imageUrl: true, set: { select: { name: true } } },
    orderBy: { id: "asc" },
    ...(Number.isFinite(LIMIT) ? { take: LIMIT } : {}),
  });
  console.log(`${cards.length} cards with external images`);

  // pokemontcg.io fallback scans, fetched lazily one set at a time
  const ptcgCache = new Map<string, Map<string, PtcgPrice> | null>();
  async function ptcgFallback(setId: string, setName: string, number: string): Promise<string | null> {
    if (!ptcgCache.has(setId)) {
      const pid = await resolvePtcgSetId(setId, setName).catch(() => null);
      ptcgCache.set(setId, pid ? await fetchPtcgSetPrices(pid).catch(() => null) : null);
    }
    return ptcgCache.get(setId)?.get(number.toLowerCase())?.image ?? null;
  }

  let done = 0;
  let skipped = 0;
  const POOL = 6;
  let idx = 0;
  async function worker() {
    for (;;) {
      const card = cards[idx++];
      if (!card) return;
      try {
        let { high, low } = variantUrls(card.imageUrl!);
        let highBody = await download(high);
        if (!highBody) {
          const alt = await ptcgFallback(card.setId, card.set.name, card.number);
          if (alt) {
            ({ high, low } = variantUrls(alt));
            highBody = await download(high);
          }
        }
        if (!highBody) {
          skipped++;
          continue;
        }
        const ext = extOf(high);
        const lowBody = (low !== high ? await download(low) : null) ?? highBody;
        await upload(`cards/${card.id}/high.${ext}`, highBody, ext);
        await upload(`cards/${card.id}/low.${ext}`, lowBody, ext);
        await prisma.card.update({
          where: { id: card.id },
          data: { imageUrl: `${PUBLIC_URL}/cards/${card.id}/high.${ext}` },
        });
        done++;
        if (done % 250 === 0) console.log(`  ${done}/${cards.length} mirrored (${skipped} skipped)`);
      } catch (err) {
        skipped++;
        console.warn(`  ${card.id}: ${err instanceof Error ? err.message : err}`);
      }
    }
  }
  await Promise.all(Array.from({ length: POOL }, worker));

  console.log(`Done. ${done} cards mirrored, ${skipped} skipped (no reachable source — rerun later).`);
  await prisma.$disconnect();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
