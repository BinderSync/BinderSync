// Switch Set.logoUrl/symbolUrl to pokemontcg.io wherever it has assets —
// run when tcgdex's asset CDN is unreliable (its API stays up, images 503).
// Usage: DATABASE_URL=<url> npx tsx -r dotenv/config scripts/prefer-ptcg-set-images.ts
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../app/generated/prisma/client.js";
import { ptcgSetImages } from "../lib/pokemontcg.js";

async function main() {
  const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL });
  const prisma = new PrismaClient({ adapter });

  const sets = await prisma.set.findMany({ select: { id: true, name: true, logoUrl: true, symbolUrl: true } });
  let changed = 0;
  for (const set of sets) {
    const imgs = await ptcgSetImages(set.id, set.name).catch(() => null);
    const logoUrl = imgs?.logo ?? set.logoUrl;
    const symbolUrl = imgs?.symbol ?? set.symbolUrl;
    if (logoUrl === set.logoUrl && symbolUrl === set.symbolUrl) continue;
    await prisma.set.update({ where: { id: set.id }, data: { logoUrl, symbolUrl } });
    changed++;
  }
  console.log(`Done. Updated ${changed}/${sets.length} sets to pokemontcg.io images.`);
  await prisma.$disconnect();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
